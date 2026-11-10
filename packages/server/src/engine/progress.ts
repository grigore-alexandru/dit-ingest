import type { Clock } from '../clock/index.js';
import type { FileProgress, ProgressSnapshot } from './types.js';

const EMA_ALPHA = 0.3;

/**
 * Coalesces progress into at most `hz` snapshots per second (spec: max 10/s to the UI). Per-file status
 * changes between two snapshots are merged (latest status wins). Throughput is an exponential moving average.
 */
export class ProgressThrottle {
  private readonly minIntervalMs: number;
  private lastEmitMs = -Infinity;
  private timer: NodeJS.Timeout | undefined;
  private changed = new Map<string, FileProgress>();
  private emaBytesPerSec = 0;
  private lastBytes = 0;
  private lastSampleMs: number | undefined;
  private readonly clock: Clock;
  private readonly build: (
    files: FileProgress[],
    mbPerSec: number,
    etaSeconds: number | null,
  ) => ProgressSnapshot;
  private readonly emit: (s: ProgressSnapshot) => void;
  private readonly bytes: () => { done: number; total: number };

  constructor(opts: {
    hz: number;
    clock: Clock;
    bytes: () => { done: number; total: number };
    build: (files: FileProgress[], mbPerSec: number, etaSeconds: number | null) => ProgressSnapshot;
    emit: (s: ProgressSnapshot) => void;
  }) {
    this.minIntervalMs = 1000 / Math.max(1, Math.min(10, opts.hz));
    this.clock = opts.clock;
    this.build = opts.build;
    this.emit = opts.emit;
    this.bytes = opts.bytes;
  }

  fileStatus(f: FileProgress): void {
    this.changed.set(`${f.itemId}\u0000${f.destinationId}`, f);
    this.touch();
  }

  /** Something changed; a snapshot goes out now or at the next allowed time. */
  touch(): void {
    if (this.timer) return;
    const wait = this.lastEmitMs + this.minIntervalMs - this.clock.monotonicMs();
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
    this.timer.unref();
  }

  /** Emits immediately (used on state changes), still respecting nothing else. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.clock.monotonicMs();
    const { done, total } = this.bytes();
    if (this.lastSampleMs !== undefined && now > this.lastSampleMs) {
      const rate = (Math.max(0, done - this.lastBytes) * 1000) / (now - this.lastSampleMs);
      this.emaBytesPerSec =
        this.emaBytesPerSec === 0 ? rate : EMA_ALPHA * rate + (1 - EMA_ALPHA) * this.emaBytesPerSec;
    }
    this.lastSampleMs = now;
    this.lastBytes = done;
    this.lastEmitMs = now;
    const files = [...this.changed.values()];
    this.changed = new Map();
    const eta = this.emaBytesPerSec > 0 ? Math.max(0, total - done) / this.emaBytesPerSec : null;
    this.emit(this.build(files, this.emaBytesPerSec / 1e6, eta));
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
