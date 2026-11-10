import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DitError } from '../errors/index.js';
import { xxh128Hex } from '../hash/index.js';
import { FaultInjectingIo } from './fault-io.js';
import { HashPool } from './hash-pool.js';
import { createRealIo, type IoProvider } from './io.js';
import { CopyJob, type EngineDeps } from './job.js';
import { Journal } from './journal.js';
import { isPartName, newPartName } from './names.js';
import { recover } from './recovery.js';
import type {
  CommitSink,
  CopyItem,
  CopyPlanInput,
  EngineEvent,
  VerifiedRecord,
  WriteGuard,
} from './types.js';

const MIB = 1024 * 1024;
let tmp: string;
let src: string;
let destA: string;
let destB: string;
let journalDir: string;
let hashes: HashPool;

beforeAll(async () => {
  hashes = await HashPool.create({
    slotSize: MIB,
    copySlots: 4,
    backgroundSlots: 2,
    verifySlots: 2,
  });
});
afterAll(async () => {
  await hashes.close();
});

beforeEach(() => {
  tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-engine-'));
  src = nodePath.join(tmp, 'card');
  destA = nodePath.join(tmp, 'ssd');
  destB = nodePath.join(tmp, 'hdd');
  journalDir = nodePath.join(tmp, 'journal');
  for (const d of [src, destA, destB]) fs.mkdirSync(d);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

class MemorySink implements CommitSink {
  readonly records = new Map<string, VerifiedRecord>();
  commitBatch(records: VerifiedRecord[]): Promise<void> {
    for (const r of records) this.records.set(`${r.itemId}|${r.destinationId}`, r);
    return Promise.resolve();
  }
  isVerified(itemId: string, destinationId: string): Promise<boolean> {
    return Promise.resolve(this.records.has(`${itemId}|${destinationId}`));
  }
}

const guard = (): WriteGuard => ({
  assertWritable(p: string) {
    if (p === src || p.startsWith(src + nodePath.sep))
      throw new DitError('SOURCE_WRITE_FORBIDDEN', 'source', { p });
  },
});

function writeSource(rel: string, bytes: number): CopyItem {
  const abs = nodePath.join(src, ...rel.split('/'));
  fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, randomBytes(bytes));
  const st = fs.statSync(abs);
  return {
    itemId: rel,
    sourceAbsPath: abs,
    sourceRelPath: rel,
    sizeBytes: st.size,
    mtimeMs: st.mtimeMs,
    targets: [destA, destB].map((root, i) => ({
      destinationId: i === 0 ? 'A' : 'B',
      destRoot: root,
      relPath: `Proj/Videos/${rel}`,
    })),
  };
}

function plan(items: CopyItem[]): CopyPlanInput {
  return {
    planId: 'p1',
    planHash: 'h',
    sessionId: 'sess1',
    items,
    destinations: [
      { destinationId: 'A', root: destA, physicalDiskKey: 'diskA', deviceKind: 'ssd' },
      { destinationId: 'B', root: destB, physicalDiskKey: 'diskB', deviceKind: 'ssd' },
    ],
    mode: 'parallel',
  };
}

function deps(io: IoProvider, sink: CommitSink): EngineDeps {
  return {
    io,
    guard: guard(),
    sink,
    journalDir,
    hashes,
    copy: {
      blockSizeBytes: MIB,
      readRetryDelaysMs: [1, 2, 3],
      fallbackBlockSizes: [256 * 1024, 64 * 1024],
      batchMs: 50,
    },
  };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = nodePath.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function treeHash(dir: string): string {
  const h = createHash('sha256');
  for (const f of walk(dir).sort()) h.update(f).update(fs.readFileSync(f));
  return h.digest('hex');
}

/** No final-named file without a record, no record without a matching file, no leftover .part. */
function checkInvariants(sink: MemorySink): void {
  const roots: Record<string, string> = { A: destA, B: destB };
  const recorded = new Set<string>();
  for (const r of sink.records.values()) {
    const abs = nodePath.join(roots[r.destinationId] ?? '', ...r.relPath.split('/'));
    expect(fs.existsSync(abs)).toBe(true);
    expect(xxh128Hex(fs.readFileSync(abs))).toBe(r.xxh128);
    recorded.add(abs);
  }
  for (const root of [destA, destB]) {
    for (const f of walk(root)) {
      expect(isPartName(nodePath.basename(f))).toBe(false);
      if (
        f.includes(`${nodePath.sep}ascmhl${nodePath.sep}`) ||
        f.includes(`${nodePath.sep}preexisting`)
      )
        continue;
      expect(recorded.has(f), f).toBe(true);
    }
  }
}

describe('copy engine', () => {
  it('copies to two destinations, verified, with MHL and progress', async () => {
    const items = [
      writeSource('C0001.MP4', 3 * MIB + 17),
      ...['a.ARW', 'b.ARW', 'c.ARW', 'd.XML'].map((n) => writeSource(n, 200_000)),
      writeSource('empty.txt', 0),
    ];
    const before = treeHash(src);
    const sink = new MemorySink();
    const job = new CopyJob(plan(items), deps(createRealIo(), sink));
    const events: EngineEvent[] = [];
    job.on((e) => events.push(e));
    const summary = await job.start();
    expect(summary.state).toBe('completed');
    expect(summary.verified).toBe(12);
    expect(sink.records.size).toBe(12);
    expect(treeHash(src)).toBe(before);
    checkInvariants(sink);
    expect(summary.mhl.filter((m) => m.manifestPath).length).toBe(2);
    expect(events.some((e) => e.type === 'card-released' && e.allVerified)).toBe(true);
    const progress = events.filter((e) => e.type === 'progress');
    expect(progress.length).toBeGreaterThan(0);
    const mtime = fs.statSync(nodePath.join(destA, 'Proj/Videos/C0001.MP4')).mtimeMs;
    expect(Math.abs(mtime - (items[0]?.mtimeMs ?? 0))).toBeLessThan(1000);
  });

  it('never opens a source path with write flags (G1)', async () => {
    const items = [writeSource('x.MP4', 2 * MIB), writeSource('y.JPG', 1000)];
    const real = createRealIo();
    const opens: { path: string; flags: string }[] = [];
    const writes: string[] = [];
    const recording: IoProvider = {
      ...real,
      partStyle: real.partStyle,
      open: (p, f, o) => {
        opens.push({ path: p, flags: f });
        return real.open(p, f, o);
      },
      mkdir: (p) => (writes.push(p), real.mkdir(p)),
      unlink: (p) => (writes.push(p), real.unlink(p)),
      utimes: (p, a, m) => (writes.push(p), real.utimes(p, a, m)),
      renameNoReplace: (a, b) => (writes.push(a, b), real.renameNoReplace(a, b)),
    };
    const sink = new MemorySink();
    expect((await new CopyJob(plan(items), deps(recording, sink)).start()).state).toBe('completed');
    const inSrc = (p: string): boolean => p.startsWith(src + nodePath.sep);
    expect(opens.filter((o) => inSrc(o.path)).length).toBeGreaterThan(0);
    expect(opens.filter((o) => inSrc(o.path) && o.flags !== 'r')).toEqual([]);
    expect(writes.filter(inSrc)).toEqual([]);
  });

  it('catches a bit flip: retries, then fails when it persists', async () => {
    const items = [writeSource('flip.MP4', 2 * MIB), writeSource('bad.MP4', MIB)];
    const io = new FaultInjectingIo(createRealIo());
    io.add({
      kind: 'bit-flip',
      match: (p) => p.startsWith(destA) && p.endsWith('.part'),
      offset: 1234,
      times: 1,
    });
    io.add({
      kind: 'bit-flip',
      match: (p) => p.startsWith(destB) && p.endsWith('.part'),
      offset: 5,
      times: Infinity,
    });
    const sink = new MemorySink();
    const job = new CopyJob(plan(items), deps(io, sink));
    const summary = await job.start();
    expect(summary.state).toBe('failed');
    expect(sink.records.has('flip.MP4|A')).toBe(true);
    expect(sink.records.has('bad.MP4|A')).toBe(true);
    expect(sink.records.has('flip.MP4|B')).toBe(false);
    expect(
      job
        .statuses()
        .filter((s) => s.destinationId === 'B')
        .every((s) => s.status === 'Failed'),
    ).toBe(true);
    checkInvariants(sink);
  });

  it('retries read errors, and marks a persistently bad block Unreadable', async () => {
    const ok = writeSource('flaky.MP4', 2 * MIB);
    const bad = writeSource('dead.MP4', 2 * MIB);
    const io = new FaultInjectingIo(createRealIo());
    io.add({ kind: 'eio-read', match: ok.sourceAbsPath, offset: MIB + 10, times: 3 });
    io.add({ kind: 'eio-read', match: bad.sourceAbsPath, offset: MIB + 10 });
    const sink = new MemorySink();
    const job = new CopyJob(plan([ok, bad]), deps(io, sink));
    const summary = await job.start();
    expect(summary.unreadable).toBe(2);
    expect(sink.records.has('flaky.MP4|A') && sink.records.has('flaky.MP4|B')).toBe(true);
    expect(
      job
        .statuses()
        .filter((s) => s.itemId === 'dead.MP4')
        .map((s) => s.status),
    ).toEqual(['Unreadable', 'Unreadable']);
    checkInvariants(sink);
  });

  it('pauses on ENOSPC and resumes after space is freed', async () => {
    const items = ['1', '2', '3', '4'].map((n) => writeSource(`f${n}.MP4`, MIB));
    const io = new FaultInjectingIo(createRealIo());
    io.add({ kind: 'enospc', match: destB, afterBytes: 2.5 * MIB });
    const sink = new MemorySink();
    const job = new CopyJob(plan(items), deps(io, sink));
    const first = await job.start();
    expect(first.state).toBe('paused');
    expect(sink.records.size).toBeLessThan(8);
    io.clear('enospc');
    const second = await job.resume();
    expect(second.state).toBe('completed');
    expect(sink.records.size).toBe(8);
    checkInvariants(sink);
  });

  it('suffixes a name collision and recognizes an identical existing file', async () => {
    const a = writeSource('dup.MP4', 300_000);
    const b = writeSource('same.MP4', 300_000);
    fs.mkdirSync(nodePath.join(destA, 'Proj/Videos'), { recursive: true });
    fs.writeFileSync(nodePath.join(destA, 'Proj/Videos/dup.MP4'), 'someone else');
    fs.copyFileSync(b.sourceAbsPath, nodePath.join(destA, 'Proj/Videos/same.MP4'));
    const sink = new MemorySink();
    const summary = await new CopyJob(plan([a, b]), deps(createRealIo(), sink)).start();
    expect(summary.state).toBe('completed');
    expect(fs.readFileSync(nodePath.join(destA, 'Proj/Videos/dup.MP4'), 'utf8')).toBe(
      'someone else',
    );
    const rec = sink.records.get('dup.MP4|A');
    expect(rec?.relPath).toBe('Proj/Videos/dup_1.MP4');
    expect(rec?.collisionSuffixed).toBe(true);
    expect(sink.records.get('same.MP4|A')?.alreadyPresent).toBe(true);
    expect(fs.existsSync(nodePath.join(destA, 'Proj/Videos/same_1.MP4'))).toBe(false);
  });

  it('recovery removes only our orphan .part files and commits uncommitted verified renames', async () => {
    const dir = nodePath.join(destA, 'Proj/Videos');
    fs.mkdirSync(dir, { recursive: true });
    const orphan = nodePath.join(dir, newPartName('dot'));
    const unlisted = nodePath.join(dir, newPartName('hidden-attr'));
    fs.writeFileSync(orphan, 'x');
    fs.writeFileSync(unlisted, 'y');
    const foreign = nodePath.join(dir, '~dit-notours.part');
    fs.writeFileSync(foreign, 'keep');
    const outside = nodePath.join(destB, newPartName('dot'));
    fs.writeFileSync(outside, 'outside the given roots');
    const final = nodePath.join(dir, 'done.MP4');
    const data = randomBytes(5000);
    fs.writeFileSync(final, data);
    const record: VerifiedRecord = {
      itemId: 'done',
      destinationId: 'A',
      relPath: 'Proj/Videos/done.MP4',
      xxh128: xxh128Hex(data),
      sizeBytes: data.length,
      verifiedAtUtc: new Date().toISOString(),
      sourceRelPath: 'done.MP4',
      collisionSuffixed: false,
      cacheBypassed: true,
    };
    const j = new Journal(journalDir, 'sess9', guard());
    j.append({
      t: 'job',
      jobId: 'j',
      planId: 'p',
      planHash: 'h',
      sessionId: 'sess9',
      destinations: [],
      at: '',
    });
    j.append({ t: 'state', jobId: 'j', state: 'running', at: '' });
    j.append({ t: 'part', jobId: 'j', itemId: 'o', destinationId: 'A', part: orphan });
    const info = {
      jobId: 'j',
      part: nodePath.join(dir, newPartName('dot')),
      final,
      destRoot: destA,
      projectRelRoot: 'Proj',
      mtimeMs: 0,
      record,
    };
    j.append({ t: 'rename', ...info });
    j.append({ t: 'renamed', ...info });
    j.close();
    fs.appendFileSync(nodePath.join(journalDir, 'sess9.jsonl'), '{"t":"torn');

    const sink = new MemorySink();
    const report = await recover({
      journalDir,
      io: createRealIo(),
      guard: guard(),
      sink,
      hashes,
      destinationRoots: [destA],
      nowUtc: new Date().toISOString(),
    });
    expect(report.removedParts.sort()).toEqual([orphan, unlisted].sort());
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
    expect(sink.records.get('done|A')?.xxh128).toBe(record.xxh128);
    expect(report.interruptedJobs.map((x) => x.jobId)).toEqual(['j']);
  });
});
