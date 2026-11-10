export interface Clock {
  /** Wall-clock epoch milliseconds (UTC). */
  nowMs(): number;
  /** Wall-clock time as a UTC ISO-8601 string. */
  nowUtcIso(): string;
  /** Monotonic milliseconds for measuring durations; unrelated to wall-clock time. */
  monotonicMs(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  nowUtcIso: () => new Date().toISOString(),
  monotonicMs: () => performance.now(),
  sleep: (ms) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
};

interface Sleeper {
  readonly wakeAtMs: number;
  readonly resolve: () => void;
}

/** Deterministic clock for tests: time only moves via `advance`, which also wakes due sleepers. */
export function createFakeClock(startMs: number): Clock & { advance(ms: number): void } {
  let elapsedMs = 0;
  let sleepers: Sleeper[] = [];

  return {
    nowMs: () => startMs + elapsedMs,
    nowUtcIso: () => new Date(startMs + elapsedMs).toISOString(),
    monotonicMs: () => elapsedMs,
    sleep(ms) {
      if (ms <= 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        sleepers.push({ wakeAtMs: elapsedMs + ms, resolve });
      });
    },
    advance(ms) {
      if (ms < 0) throw new RangeError('advance requires a non-negative duration');
      elapsedMs += ms;
      const due = sleepers.filter((s) => s.wakeAtMs <= elapsedMs);
      sleepers = sleepers.filter((s) => s.wakeAtMs > elapsedMs);
      for (const s of due) s.resolve();
    },
  };
}
