import type { IsoUtc } from './ids.js';
import type { TimeConfidence, TimeSource } from './media.js';

/**
 * What a zoneless QuickTime `CreateDate` holds for a camera family (docs/research/video-createdate.md §1, §7):
 * - `camera-utc`: wall-clock minus the camera's own zone setting (Sony, Canon, Nikon Z). Never shift it again by
 *   the camera clock offset — that double-corrects.
 * - `true-utc`: network-synced UTC (iPhone, Android).
 * - `wall-clock`: the camera clock with no zone (GoPro, DJI drones, Panasonic, Fujifilm, older Nikon).
 * - `ambiguous`: unknown maker or unconfirmed behaviour; decided against the card mtime and flagged.
 */
export type VideoClockKind = 'camera-utc' | 'true-utc' | 'wall-clock' | 'ambiguous';

/** Per-maker time profile. `verified` = confirmed with a real sample from that body/model. */
export interface TimeProfile {
  id: string;
  videoCreateDate: VideoClockKind;
  /** Whether the video `CreateDate` marks the start or the end of recording (Android, DJI: end). */
  createDateAt: 'start' | 'end';
  verified: boolean;
}

export const TIME_NOTE_CODES = [
  'invalid-date', // a date field was present but unparseable or all-zero
  'assumed-project-zone', // no camera clock known: wall-clock interpreted in the project zone
  'dst-ambiguous', // wall-clock fell in a DST fold/gap of the zone; resolved with 'compatible'
  'embedded-offset-overridden', // OffsetTime*/zoned field differs from the declared camera clock; clock wins
  'camera-zone-corrected', // camera-UTC corrected by (camera zone − declared clock)
  'camera-utc-not-shifted', // double-correction guard: camera clock offset NOT applied to a camera-UTC value
  'end-time-adjusted', // end-of-recording time moved back by the clip duration
  'ambiguous-video-time', // UTC vs wall-clock reading of CreateDate could not be confirmed
  'ambiguous-video-day', // the two readings fall on different project days → review (Inbox)
  'gps-clock-disagreement', // GPS time vs camera wall-clock is not a whole quarter-hour apart (drift/stale fix)
  'clock-offset-disagrees-with-gps', // declared camera clock differs from the GPS-measured offset
  'mtime-fallback', // only the file modification time was available
  'no-date', // no usable time at all
  'implausible-before-2005',
  'implausible-camera-default', // camera reset date (e.g. 2000-01-01 00:00)
  'implausible-outside-project', // far outside the project window
] as const;
export type TimeNoteCode = (typeof TIME_NOTE_CODES)[number];

export interface TimeNote {
  code: TimeNoteCode;
  detail: string | null;
}

/** Result of the time model for one file. Times are derived; original metadata is never modified. */
export interface TimeResult {
  /** Real capture instant (start of recording for video), null when no usable date exists. */
  utc: IsoUtc | null;
  /** Capture time in the project zone, ISO-8601 with offset, e.g. `2026-11-02T14:30:12.000-08:00`. */
  local: string | null;
  /** IANA zone used for `local` (the project segment active at `utc`). */
  zone: string | null;
  source: TimeSource | null;
  confidence: TimeConfidence;
  cameraKey: string;
  /** True when the date looks wrong (camera reset, before 2005, far outside the project): needs review. */
  implausible: boolean;
  notes: TimeNote[];
}

/** The lived project day a capture belongs to (day cutoff applied). */
export interface DayAssignment {
  /** 1-based from the project start date; 0 for pre-start footage (`Day 00 - <date>`, decision D5). */
  dayIndex: number;
  /** Lived date, `YYYY-MM-DD`. */
  isoDate: string;
  /** Lived date, European `DD.MM.YYYY`. */
  dayDate: string;
  /** Folder label, e.g. `Day 03 - 01.11.2026` or `Day 00 - 29.10.2026`. */
  label: string;
  preStart: boolean;
  /** After the optional project end date → normal Inbox (D5). */
  afterEnd: boolean;
}

export type DayPart = 'day' | 'evening';

/** Camera clock offset measured from GPS samples of one camera body. */
export interface GpsCalibration {
  cameraKey: string;
  offsetMinutes: number;
  sampleCount: number;
  /** max − min of the per-sample offsets, in minutes. */
  spreadMinutes: number;
  /** Samples agree within tolerance; inconsistent results must not be applied automatically. */
  consistent: boolean;
}
