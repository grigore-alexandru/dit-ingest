import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { DitError } from '../errors/index.js';
import { xxh128Hex } from '../hash/index.js';

/** A fixed block inside the shared arena. `buf` is a Buffer view over shared memory. */
export interface Slot {
  readonly buf: Buffer;
  readonly offset: number;
  readonly size: number;
}

/** Fixed set of slots; `acquire` waits when all are in use (backpressure, bounded memory). */
export class SlotPool {
  private readonly free: Slot[] = [];
  private readonly waiters: ((s: Slot) => void)[] = [];

  constructor(arena: SharedArrayBuffer, start: number, count: number, size: number) {
    for (let i = 0; i < count; i++) {
      const offset = start + i * size;
      this.free.push({ buf: Buffer.from(arena, offset, size), offset, size });
    }
  }

  acquire(): Promise<Slot> {
    const s = this.free.pop();
    if (s) return Promise.resolve(s);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(slot: Slot): void {
    const w = this.waiters.shift();
    if (w) w(slot);
    else this.free.push(slot);
  }
}

/** Incremental xxh128 computed in a worker thread over slots of the shared arena; updates apply in call order. */
export interface HashStream {
  /** Hashes `slot.buf[0, length)`; resolves once the worker is done with the slot. */
  update(slot: Slot, length: number): Promise<void>;
  digest(): Promise<string>;
  /** Frees the worker-side state of an abandoned stream. */
  dispose(): void;
}

// Self-contained CommonJS worker (eval): it cannot import the TypeScript sources. Only Buffers built over the
// arena reach the addon, which crashes on non-Buffer input.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { XXHash128 } = require(workerData.addonPath);
const arena = workerData.arena;
const seed = Buffer.alloc(8);
const states = new Map();
parentPort.on('message', (m) => {
  try {
    if (m.op === 'open') {
      states.set(m.id, new XXHash128(seed));
    } else if (m.op === 'update') {
      const h = states.get(m.id);
      if (!h) throw new Error('unknown hash stream');
      if (!Number.isSafeInteger(m.off) || !Number.isSafeInteger(m.len) || m.off < 0 || m.len < 0 || m.off + m.len > arena.byteLength) throw new Error('slot range out of bounds');
      h.update(Buffer.from(arena, m.off, m.len));
      parentPort.postMessage({ op: 'ack', id: m.id, seq: m.seq });
    } else if (m.op === 'digest') {
      const h = states.get(m.id);
      if (!h) throw new Error('unknown hash stream');
      states.delete(m.id);
      parentPort.postMessage({ op: 'ack', id: m.id, seq: m.seq, hex: h.digest().toString('hex') });
    } else if (m.op === 'drop') {
      states.delete(m.id);
    }
  } catch (e) {
    parentPort.postMessage({ op: 'error', id: m.id, seq: m.seq, message: String((e && e.message) || e) });
  }
});
`;

interface Pending {
  resolve: (hex: string | undefined) => void;
  reject: (e: Error) => void;
}

interface WorkerReply {
  op: 'ack' | 'error';
  id: number;
  seq: number;
  hex?: string;
  message?: string;
}

class HashWorker {
  private readonly worker: Worker;
  private readonly pending = new Map<string, Pending>();
  private failure: Error | undefined;

  constructor(arena: SharedArrayBuffer, addonPath: string) {
    this.worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { arena, addonPath } });
    this.worker.unref();
    this.worker.on('message', (m: WorkerReply) => {
      const key = `${String(m.id)}:${String(m.seq)}`;
      const p = this.pending.get(key);
      if (!p) return;
      this.pending.delete(key);
      if (m.op === 'error') p.reject(new DitError('INTERNAL', `hash worker: ${m.message ?? ''}`));
      else p.resolve(m.hex);
    });
    const fail = (e: Error): void => {
      this.failure = new DitError('INTERNAL', 'hash worker stopped', {}, { cause: e });
      for (const p of this.pending.values()) p.reject(this.failure);
      this.pending.clear();
    };
    this.worker.on('error', fail);
    this.worker.on('exit', (code) => {
      fail(new Error(`exit ${String(code)}`));
    });
  }

  post(msg: {
    op: string;
    id: number;
    seq: number;
    off?: number;
    len?: number;
  }): Promise<string | undefined> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.pending.set(`${String(msg.id)}:${String(msg.seq)}`, { resolve, reject });
      this.worker.postMessage(msg);
    });
  }

  send(msg: { op: string; id: number }): void {
    if (!this.failure) this.worker.postMessage(msg);
  }

  async terminate(): Promise<void> {
    await this.worker.terminate();
  }
}

export interface HashPoolOptions {
  slotSize: number;
  copySlots: number;
  backgroundSlots: number;
  verifySlots: number;
  workers?: number;
}

/**
 * Worker-thread xxh128 over a SharedArrayBuffer arena split into three slot pools: card copy, background
 * (cascade) copy and verification. The main thread never hashes bulk data.
 */
export class HashPool {
  readonly copySlots: SlotPool;
  readonly backgroundSlots: SlotPool;
  readonly verifySlots: SlotPool;
  private readonly workers: HashWorker[];
  private nextId = 1;

  private constructor(opts: HashPoolOptions) {
    const total = opts.copySlots + opts.backgroundSlots + opts.verifySlots;
    const arena = new SharedArrayBuffer(total * opts.slotSize);
    this.copySlots = new SlotPool(arena, 0, opts.copySlots, opts.slotSize);
    this.backgroundSlots = new SlotPool(
      arena,
      opts.copySlots * opts.slotSize,
      opts.backgroundSlots,
      opts.slotSize,
    );
    this.verifySlots = new SlotPool(
      arena,
      (opts.copySlots + opts.backgroundSlots) * opts.slotSize,
      opts.verifySlots,
      opts.slotSize,
    );
    let addonPath: string;
    try {
      addonPath = createRequire(import.meta.url).resolve('xxhash-addon');
    } catch (cause) {
      throw new DitError(
        'DEPENDENCY_MISSING',
        'xxhash-addon not found',
        { dependency: 'xxhash-addon' },
        { cause },
      );
    }
    this.workers = Array.from(
      { length: opts.workers ?? 2 },
      () => new HashWorker(arena, addonPath),
    );
  }

  /** Starts the workers and checks they hash exactly like `src/hash` (same addon, same seed). */
  static async create(opts: HashPoolOptions): Promise<HashPool> {
    const pool = new HashPool(opts);
    const probe = Buffer.from('dit-ingest hash worker self-test', 'utf8');
    const expected = xxh128Hex(probe);
    for (const w of pool.workers) {
      const slot = await pool.verifySlots.acquire();
      try {
        probe.copy(slot.buf);
        const s = pool.streamOn(w);
        await s.update(slot, probe.length);
        const got = await s.digest();
        if (got !== expected) {
          await pool.close();
          throw new DitError('INTERNAL', 'hash worker self-test failed', { expected, got });
        }
      } finally {
        pool.verifySlots.release(slot);
      }
    }
    return pool;
  }

  stream(): HashStream {
    const w = this.workers[this.nextId % this.workers.length];
    if (!w) throw new DitError('INTERNAL', 'hash pool has no workers');
    return this.streamOn(w);
  }

  private streamOn(w: HashWorker): HashStream {
    const id = this.nextId++;
    let seq = 0;
    let done = false;
    w.send({ op: 'open', id });
    return {
      update: async (slot, length) => {
        if (done) throw new DitError('INTERNAL', 'hash stream already finalized');
        await w.post({ op: 'update', id, seq: ++seq, off: slot.offset, len: length });
      },
      digest: async () => {
        if (done) throw new DitError('INTERNAL', 'hash stream already finalized');
        done = true;
        const hex = await w.post({ op: 'digest', id, seq: ++seq });
        if (hex === undefined) throw new DitError('INTERNAL', 'hash worker returned no digest');
        return hex;
      },
      dispose: () => {
        if (done) return;
        done = true;
        w.send({ op: 'drop', id });
      },
    };
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}
