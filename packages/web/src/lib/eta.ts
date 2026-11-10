/**
 * Moving-average throughput over a sliding time window, from (time, cumulative bytes) samples
 * reported by the server. The average is (Δbytes / Δt) across the window, which is robust to
 * jittery instantaneous rates. Nothing is extrapolated: without fresh samples there is no rate.
 */
export const DEFAULT_WINDOW_MS = 15_000;
/** Minimum span of samples before a rate (and therefore an ETA) is reported. */
export const MIN_SPAN_MS = 1_000;

interface Sample {
  t: number;
  bytes: number;
}

export class RateWindow {
  private samples: Sample[] = [];

  constructor(private readonly windowMs: number = DEFAULT_WINDOW_MS) {}

  push(tMs: number, cumulativeBytes: number): void {
    const prev = this.samples[this.samples.length - 1];
    if (prev && (tMs < prev.t || cumulativeBytes < prev.bytes)) {
      // Clock went backwards or the job restarted a file set: start over rather than mix series.
      this.samples = [];
    }
    const last = this.samples[this.samples.length - 1];
    if (last?.t === tMs) {
      last.bytes = cumulativeBytes;
    } else {
      this.samples.push({ t: tMs, bytes: cumulativeBytes });
    }
    const cutoff = tMs - this.windowMs;
    // Keep one sample at/before the cutoff so the window spans the full duration.
    while (this.samples.length > 2 && (this.samples[1]?.t ?? Infinity) <= cutoff)
      this.samples.shift();
  }

  reset(): void {
    this.samples = [];
  }

  /** Average bytes/s over the window, or null when the samples span less than MIN_SPAN_MS. */
  rate(): number | null {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last) return null;
    const span = last.t - first.t;
    if (span < MIN_SPAN_MS) return null;
    return ((last.bytes - first.bytes) / span) * 1000;
  }

  /** Seconds to transfer `remainingBytes` at the moving-average rate; null if unknown. */
  eta(remainingBytes: number): number | null {
    if (remainingBytes <= 0) return 0;
    const r = this.rate();
    if (r === null || r <= 0) return null;
    return remainingBytes / r;
  }
}
