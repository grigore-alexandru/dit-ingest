// Display formatting. Decimal units (1 GB = 10^9 bytes), as Finder / Explorer report capacities.

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const d = unit === 0 ? 0 : value >= 100 ? Math.min(digits, 1) : digits;
  return `${value.toFixed(d)} ${UNITS[unit] ?? 'B'}`;
}

/** Throughput in MB/s, always in MB so the number is comparable while it changes. */
export function formatRate(bytesPerSec: number | null): string {
  if (bytesPerSec === null || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return '—';
  return `${(bytesPerSec / 1e6).toFixed(1)} MB/s`;
}

/** h:mm:ss (or m:ss under an hour). */
export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${String(h)}:${pad(m)}:${pad(sec)}` : `${String(m)}:${pad(sec)}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return '—';
  return `${(Math.max(0, Math.min(1, fraction)) * 100).toFixed(1)}%`;
}

/** "2026-11-05T22:14:03" → "05.11.2026 22:14". */
export function formatLocalDateTime(local: string | null): string {
  if (local === null) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local);
  if (!m) return local;
  return `${m[3] ?? ''}.${m[2] ?? ''}.${m[1] ?? ''} ${m[4] ?? ''}:${m[5] ?? ''}`;
}

/** "2026-11-05" → "05.11.2026". */
export function formatLocalDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? `${m[3] ?? ''}.${m[2] ?? ''}.${m[1] ?? ''}` : date;
}

/** UTC ISO → local wall clock of the viewer, "05.11.2026 22:14". */
export function formatIso(iso: string | null): string {
  if (iso === null) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '−' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}
