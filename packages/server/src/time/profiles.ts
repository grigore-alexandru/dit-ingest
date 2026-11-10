import type { TimeProfile } from '@dit/shared';
import type { CameraIdentity } from './camera-key.js';

/**
 * Default per-maker time profiles from docs/research/video-createdate.md §7. None is sample-verified for
 * video yet (decision D2), so `verified` is false everywhere; a confirmed profile can be passed explicitly.
 */
export const TIME_PROFILES = {
  sony: { id: 'sony', videoCreateDate: 'camera-utc', createDateAt: 'start', verified: false },
  canon: { id: 'canon', videoCreateDate: 'camera-utc', createDateAt: 'start', verified: false },
  'nikon-z': {
    id: 'nikon-z',
    videoCreateDate: 'camera-utc',
    createDateAt: 'start',
    verified: false,
  },
  nikon: { id: 'nikon', videoCreateDate: 'wall-clock', createDateAt: 'start', verified: false },
  apple: { id: 'apple', videoCreateDate: 'true-utc', createDateAt: 'start', verified: false },
  android: { id: 'android', videoCreateDate: 'true-utc', createDateAt: 'end', verified: false },
  panasonic: {
    id: 'panasonic',
    videoCreateDate: 'wall-clock',
    createDateAt: 'start',
    verified: false,
  },
  fujifilm: {
    id: 'fujifilm',
    videoCreateDate: 'wall-clock',
    createDateAt: 'start',
    verified: false,
  },
  gopro: { id: 'gopro', videoCreateDate: 'wall-clock', createDateAt: 'start', verified: false },
  'dji-drone': {
    id: 'dji-drone',
    videoCreateDate: 'wall-clock',
    createDateAt: 'end',
    verified: false,
  },
  'dji-osmo': {
    id: 'dji-osmo',
    videoCreateDate: 'ambiguous',
    createDateAt: 'start',
    verified: false,
  },
  insta360: {
    id: 'insta360',
    videoCreateDate: 'ambiguous',
    createDateAt: 'start',
    verified: false,
  },
  unknown: { id: 'unknown', videoCreateDate: 'ambiguous', createDateAt: 'start', verified: false },
} as const satisfies Record<string, TimeProfile>;

export type TimeProfileId = keyof typeof TIME_PROFILES;

const ANDROID_MAKES = [
  'SAMSUNG',
  'GOOGLE',
  'XIAOMI',
  'ONEPLUS',
  'HUAWEI',
  'OPPO',
  'MOTOROLA',
  'HONOR',
  'VIVO',
];

/** Picks the default time profile for a camera from its make/model. */
export function profileFor(id: Pick<CameraIdentity, 'make' | 'model'>): TimeProfile {
  const make = (id.make ?? '').trim().toUpperCase();
  const model = (id.model ?? '').trim().toUpperCase();
  const pick = (key: TimeProfileId): TimeProfile => ({ ...TIME_PROFILES[key] });

  if (make.startsWith('SONY')) return pick('sony');
  if (make.startsWith('CANON')) return pick('canon');
  if (make.startsWith('NIKON')) return pick(/^(NIKON )?Z/.test(model) ? 'nikon-z' : 'nikon');
  if (make.startsWith('APPLE')) return pick('apple');
  if (make.startsWith('PANASONIC')) return pick('panasonic');
  if (make.startsWith('FUJIFILM')) return pick('fujifilm');
  if (make.startsWith('GOPRO')) return pick('gopro');
  if (make.startsWith('DJI'))
    return pick(/^(FC|L\d|HASSELBLAD)/.test(model) ? 'dji-drone' : 'dji-osmo');
  if (make.startsWith('INSTA360') || make.startsWith('ARASHI')) return pick('insta360');
  if (ANDROID_MAKES.some((m) => make.startsWith(m))) return pick('android');
  return pick('unknown');
}
