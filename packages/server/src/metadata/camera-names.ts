import fs from 'node:fs/promises';
import nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppPaths } from '../config/index.js';
import { DitError } from '../errors/index.js';
import { cameraKeyFor, modelKeyFor, type CameraIdentity } from '../time/camera-key.js';

/**
 * Camera labels used in file names (`{YYYYMMDD}_{HHMMSS}_{Camera}_{Original}`). No `_` (it separates the
 * name prefix), no spaces, filename-safe on Windows and macOS.
 */
export const CAMERA_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;

/** Default model → label table (keys compared case-insensitively). Users edit `cameras.json`. */
export const DEFAULT_CAMERA_MODELS: Readonly<Record<string, string>> = {
  // Sony
  'ILCE-6000': 'A6000',
  'ILCE-6100': 'A6100',
  'ILCE-6300': 'A6300',
  'ILCE-6400': 'A6400',
  'ILCE-6500': 'A6500',
  'ILCE-6600': 'A6600',
  'ILCE-6700': 'A6700',
  'ILCE-7M3': 'A7III',
  'ILCE-7M4': 'A7IV',
  'ILCE-7RM3': 'A7RIII',
  'ILCE-7RM4': 'A7RIV',
  'ILCE-7RM5': 'A7RV',
  'ILCE-7SM3': 'A7SIII',
  'ILCE-7C': 'A7C',
  'ILCE-7CM2': 'A7CII',
  'ILCE-1': 'A1',
  'ILME-FX3': 'FX3',
  'ILME-FX30': 'FX30',
  'ZV-E10': 'ZVE10',
  // DJI drones report internal FC codes
  FC220: 'MavicPro',
  FC2103: 'MavicAir',
  FC3170: 'Air2',
  FC3411: 'Air2S',
  FC6310: 'P4Pro',
  FC7303: 'Mini2',
  FC3582: 'Mini3Pro',
  FC8482: 'Mini4Pro',
  'L2D-20C': 'Mavic3',
  // GoPro
  'HERO8 BLACK': 'HERO8',
  'HERO9 BLACK': 'HERO9',
  'HERO10 BLACK': 'HERO10',
  'HERO11 BLACK': 'HERO11',
  'HERO12 BLACK': 'HERO12',
  'HERO13 BLACK': 'HERO13',
  // iPhone
  'IPHONE 14 PRO': 'iPhone14Pro',
  'IPHONE 15 PRO': 'iPhone15Pro',
  'IPHONE 15 PRO MAX': 'iPhone15ProMax',
  'IPHONE 16 PRO': 'iPhone16Pro',
  'IPHONE 16 PRO MAX': 'iPhone16ProMax',
  'IPHONE 17 PRO': 'iPhone17Pro',
};

const label = z
  .string()
  .regex(CAMERA_LABEL_RE, 'camera label: letters, digits and "-" only (max 32)');

const BodySchema = z
  .object({
    label,
    modelKey: z.string(),
    /** true = proposed by the app; user-set labels are never changed automatically. */
    auto: z.boolean(),
  })
  .strict();

export const CameraNamesSchema = z
  .object({
    schema: z.literal(1),
    models: z.record(z.string(), label).default({}),
    bodies: z.record(z.string(), BodySchema).default({}),
  })
  .strict();

export type CameraNameTable = z.output<typeof CameraNamesSchema>;
export type BodyLabel = z.output<typeof BodySchema>;

export interface LabelChange {
  cameraKey: string;
  from: string;
  to: string;
}

export interface CameraLabelResult {
  cameraKey: string;
  /** null when the file carries no make or model. */
  label: string | null;
  /** The updated table (input is never mutated); persist it with `saveCameraNames` when `changed`. */
  table: CameraNameTable;
  changed: boolean;
  /** Existing auto labels renamed because a second body of the same model appeared (`A7IV` → `A7IV-A`). */
  renamed: LabelChange[];
}

export function defaultCameraNames(): CameraNameTable {
  return { schema: 1, models: { ...DEFAULT_CAMERA_MODELS }, bodies: {} };
}

/** `<config dir>/cameras.json`, next to `config.json`. */
export function cameraNamesFile(paths: Pick<AppPaths, 'configFile'>): string {
  return nodePath.join(nodePath.dirname(paths.configFile), 'cameras.json');
}

function sanitize(v: string | null): string {
  return (v ?? '')
    .normalize('NFC')
    .replace(/[^A-Za-z0-9-]/g, '')
    .replace(/^-+/, '')
    .slice(0, 32);
}

/** Model label from the table (case-insensitive), else the model with unsafe characters removed, else the make. */
export function modelLabel(
  table: CameraNameTable,
  id: Pick<CameraIdentity, 'make' | 'model'>,
): string | null {
  const model = (id.model ?? '').normalize('NFC').trim().toUpperCase();
  if (model !== '') {
    for (const [k, v] of Object.entries(table.models)) {
      if (k.normalize('NFC').trim().toUpperCase() === model) return v;
    }
  }
  const fallback = sanitize(id.model) || sanitize(id.make);
  return fallback === '' ? null : fallback;
}

function suffix(n: number): string {
  return n < 26 ? String.fromCharCode(65 + n) : String(n + 1);
}

/**
 * Label of the camera that shot a file. Bodies with a serial are remembered by serial; when a second body of
 * the same model appears both get distinct labels (`A7IV-A`, `A7IV-B`), only auto labels are renamed.
 */
export function resolveCameraLabel(table: CameraNameTable, id: CameraIdentity): CameraLabelResult {
  const cameraKey = cameraKeyFor(id);
  const base = modelLabel(table, id);
  const serial = (id.bodySerial ?? '').trim();
  const unchanged = { cameraKey, table, changed: false, renamed: [] };
  if (base === null) return { ...unchanged, label: null };
  if (serial === '') return { ...unchanged, label: base };
  const known = table.bodies[cameraKey];
  if (known !== undefined) return { ...unchanged, label: known.label };

  const modelKey = modelKeyFor(id);
  const bodies: Record<string, BodyLabel> = { ...table.bodies };
  const siblings = Object.entries(bodies).filter(([, b]) => b.modelKey === modelKey);
  const renamed: LabelChange[] = [];
  let next = base;
  if (siblings.length > 0) {
    const [onlyKey, only] = siblings.length === 1 ? (siblings[0] ?? []) : [];
    if (onlyKey !== undefined && only !== undefined && only.auto && only.label === base) {
      bodies[onlyKey] = { ...only, label: `${base}-A` };
      renamed.push({ cameraKey: onlyKey, from: only.label, to: `${base}-A` });
    }
    const used = new Set(Object.values(bodies).map((b) => b.label.toUpperCase()));
    let n = 0;
    while (used.has(`${base}-${suffix(n)}`.toUpperCase())) n++;
    next = `${base}-${suffix(n)}`;
  }
  bodies[cameraKey] = { label: next, modelKey, auto: true };
  return { cameraKey, label: next, table: { ...table, bodies }, changed: true, renamed };
}

/** User-chosen label for a body (remembered by serial). Labels must be valid and unique across bodies. */
export function setBodyLabel(
  table: CameraNameTable,
  id: CameraIdentity,
  newLabel: string,
): CameraNameTable {
  if (!CAMERA_LABEL_RE.test(newLabel)) {
    throw new DitError('INVALID_INPUT', `Invalid camera label: ${newLabel}`, { label: newLabel });
  }
  const cameraKey = cameraKeyFor(id);
  const clash = Object.entries(table.bodies).find(
    ([k, b]) => k !== cameraKey && b.label.toUpperCase() === newLabel.toUpperCase(),
  );
  if (clash !== undefined) {
    throw new DitError(
      'INVALID_INPUT',
      `Camera label ${newLabel} is already used by another body`,
      {
        label: newLabel,
        cameraKey: clash[0],
      },
    );
  }
  return {
    ...table,
    bodies: {
      ...table.bodies,
      [cameraKey]: { label: newLabel, modelKey: modelKeyFor(id), auto: false },
    },
  };
}

function invalid(file: string, issues: z.ZodIssue[]): DitError {
  const summary = issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  return new DitError('INVALID_INPUT', `Invalid camera names in ${file}: ${summary}`, {
    file,
    issues,
  });
}

/**
 * Loads the editable camera table. A missing file is created with the defaults; entries in the file override
 * the defaults. An invalid file throws INVALID_INPUT and is left untouched.
 */
export async function loadCameraNames(
  paths: Pick<AppPaths, 'configFile'>,
): Promise<CameraNameTable> {
  const file = cameraNamesFile(paths);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const table = defaultCameraNames();
      await saveCameraNames(paths, table);
      return table;
    }
    throw new DitError('READ_ERROR', `Cannot read camera names ${file}`, { file }, { cause: err });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new DitError(
      'INVALID_INPUT',
      `Camera names ${file} is not valid JSON`,
      { file },
      { cause: err },
    );
  }
  const parsed = CameraNamesSchema.safeParse(json);
  if (!parsed.success) throw invalid(file, parsed.error.issues);
  return { ...parsed.data, models: { ...DEFAULT_CAMERA_MODELS, ...parsed.data.models } };
}

/** Validates then writes atomically (temp file in the same folder, fsync, rename). */
export async function saveCameraNames(
  paths: Pick<AppPaths, 'configFile'>,
  table: CameraNameTable,
): Promise<void> {
  const file = cameraNamesFile(paths);
  const parsed = CameraNamesSchema.safeParse(table);
  if (!parsed.success) throw invalid(file, parsed.error.issues);
  await fs.mkdir(nodePath.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, file);
}
