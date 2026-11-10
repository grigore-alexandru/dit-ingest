import type { CameraClock, GpsCalibration } from '@dit/shared';
import { parseMetaDateTime, wallAsUtcMs, wallMinusOffsetMs } from './parse.js';

export interface GpsSample {
  cameraKey: string;
  /** Raw camera wall-clock (`DateTimeOriginal`). */
  dateTimeOriginal: string | null;
  /** Raw GPS UTC time of the same frame. */
  gpsDateTime: string | null;
}

/** Samples of one camera must agree within this many minutes to be applied automatically. */
export const GPS_CALIBRATION_TOLERANCE_MIN = 5;

function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? hi : Math.round(((sorted[mid - 1] ?? hi) + hi) / 2);
}

/**
 * Measures each camera's clock offset (wall-clock − UTC, whole minutes) from frames that carry both the camera
 * time and GPS time (spec: "Dacă există, calibrează automat offsetul camerei"). Median per camera; samples that
 * disagree by more than the tolerance make the result `consistent: false`.
 */
export function calibrateFromGps(samples: readonly GpsSample[]): GpsCalibration[] {
  const byCamera = new Map<string, number[]>();
  for (const s of samples) {
    const wall = parseMetaDateTime(s.dateTimeOriginal);
    const gps = parseMetaDateTime(s.gpsDateTime);
    if (wall === null || gps === null) continue;
    const gpsMs = wallMinusOffsetMs(gps.wall, gps.offsetMinutes ?? 0);
    const offset = Math.round((wallAsUtcMs(wall.wall) - gpsMs) / 60_000);
    const list = byCamera.get(s.cameraKey) ?? [];
    list.push(offset);
    byCamera.set(s.cameraKey, list);
  }
  return [...byCamera.entries()].map(([cameraKey, offsets]) => {
    const sorted = [...offsets].sort((a, b) => a - b);
    const spreadMinutes = (sorted.at(-1) ?? 0) - (sorted[0] ?? 0);
    return {
      cameraKey,
      offsetMinutes: median(sorted),
      sampleCount: sorted.length,
      spreadMinutes,
      consistent: spreadMinutes <= GPS_CALIBRATION_TOLERANCE_MIN,
    };
  });
}

/** The camera clock to store for a consistent calibration; null when it must not be applied automatically. */
export function clockFromCalibration(cal: GpsCalibration): CameraClock | null {
  if (!cal.consistent || cal.sampleCount === 0) return null;
  return { cameraKey: cal.cameraKey, offsetMinutes: cal.offsetMinutes, source: 'gps-calibration' };
}

export interface CalibrationCandidate {
  cameraKey: string;
  /** Capture time used for spreading the samples (any monotonic clock, e.g. wall-clock ms); null = unknown. */
  timeMs: number | null;
  hasGps?: boolean;
}

/**
 * Picks up to `perCamera` files per camera for the user to confirm the time profile/offset: GPS-tagged files
 * first, then evenly spread over the camera's time range (first, middle, last…). Order of cameras = first seen.
 */
export function selectCalibrationSamples<T extends CalibrationCandidate>(
  items: readonly T[],
  perCamera = 3,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(item.cameraKey) ?? [];
    list.push(item);
    groups.set(item.cameraKey, list);
  }
  const byTime = (a: T, b: T): number =>
    (a.timeMs ?? Number.POSITIVE_INFINITY) - (b.timeMs ?? Number.POSITIVE_INFINITY);
  const spread = (pool: T[], n: number): T[] => {
    if (n <= 0) return [];
    if (pool.length <= n) return pool;
    if (n === 1) return pool.slice(0, 1);
    const idx = new Set<number>();
    for (let k = 0; k < n; k++) idx.add(Math.round((k * (pool.length - 1)) / (n - 1)));
    return [...idx].sort((a, b) => a - b).flatMap((i) => pool.slice(i, i + 1));
  };

  const out = new Map<string, T[]>();
  for (const [key, list] of groups) {
    const gps = list.filter((i) => i.hasGps === true).sort(byTime);
    const rest = list.filter((i) => i.hasGps !== true).sort(byTime);
    const fromGps = spread(gps, perCamera);
    const picked = [...fromGps, ...spread(rest, perCamera - fromGps.length)].sort(byTime);
    out.set(key, picked);
  }
  return out;
}
