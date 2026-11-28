import fs from 'node:fs';
import type { CardId, CardIdentity, DriveFile, VolumeInfo } from '@dit/shared';
import { DitError } from '../errors/index.js';
import type { PlatformProvider, WatchHandle } from '../platform/types.js';
import {
  computeCardFingerprint,
  listCardFiles,
  readFileHead,
  type HashHex,
} from './card-fingerprint.js';
import { recognizeAndRecord, type RecognitionDecision } from './card-recognition.js';
import { detectDriveClones, DIT_DIR, readDriveFile, type DriveClone } from './drive-file.js';
import type { IdentityStore } from './identity-store.js';
import { createWriteGuard, type WriteGuard } from './write-guard.js';

export type DeviceRole = 'source-candidate' | 'destination' | 'unassigned';

export interface DeviceEntry {
  volume: VolumeInfo;
  role: DeviceRole;
  drive: DriveFile | null;
  /** Camera folders found at the volume root (DCIM, PRIVATE, …). */
  cameraFolders: string[];
  /** False when the root could not be read yet (just mounted, permission prompt pending, …). */
  ready: boolean;
  error: string | null;
  card: CardIdentity | null;
}

export type DeviceEvent =
  | { type: 'source-inserted'; entry: DeviceEntry }
  | { type: 'source-removed'; entry: DeviceEntry }
  | { type: 'destination-connected'; entry: DeviceEntry; clone: DriveClone | null }
  | { type: 'destination-disconnected'; entry: DeviceEntry };

export interface VolumeInspection {
  readable: boolean;
  rootNames: string[];
  drive: DriveFile | null;
  error: string | null;
}

/** Read-only look at a volume root: entry names and `_DIT/drive.json`. */
export type VolumeInspector = (mountPath: string) => Promise<VolumeInspection>;

export const defaultInspector: VolumeInspector = async (mountPath) => {
  let rootNames: string[];
  try {
    rootNames = await fs.promises.readdir(mountPath);
  } catch (e) {
    return { readable: false, rootNames: [], drive: null, error: (e as Error).message };
  }
  if (!rootNames.some((n) => n.toLowerCase() === DIT_DIR.toLowerCase()))
    return { readable: true, rootNames, drive: null, error: null };
  try {
    return { readable: true, rootNames, drive: await readDriveFile(mountPath), error: null };
  } catch (e) {
    return { readable: true, rootNames, drive: null, error: (e as Error).message };
  }
};

/** Root folders cameras and recorders create (Sony, Canon, Panasonic, DJI, GoPro, Blackmagic, …). */
const CAMERA_FOLDERS = new Set([
  'dcim',
  'private',
  'avchd',
  'mp_root',
  'clips',
  'xdroot',
  'contents',
  'bpav',
  'm4root',
]);

/** Root entries that say nothing about the volume's purpose (OS bookkeeping and hidden names). */
const SYSTEM_ENTRIES = new Set(['system volume information', '$recycle.bin', 'lost+found']);

/** At this many ordinary root folders a volume with camera folders is a working drive, not a card. */
const GENERAL_PURPOSE_FOLDERS = 5;

function userFolderCount(rootNames: readonly string[]): number {
  return rootNames.filter((n) => {
    const l = n.toLowerCase();
    return (
      !n.startsWith('.') && !n.startsWith('$') && !SYSTEM_ENTRIES.has(l) && !CAMERA_FOLDERS.has(l)
    );
  }).length;
}

export function cameraFoldersOf(rootNames: readonly string[]): string[] {
  return rootNames.filter((n) => CAMERA_FOLDERS.has(n.toLowerCase())).sort();
}

/**
 * Role rules: a volume with `_DIT/drive.json` is a destination; internal and network volumes are
 * never offered as cards; a card-like volume (SD kind) or any volume with camera folders is a
 * candidate source (research §1.6 content override, e.g. CFexpress readers that look like SSDs).
 */
export function assignRole(volume: VolumeInfo, inspection: VolumeInspection): DeviceRole {
  if (inspection.drive !== null) return 'destination';
  if (volume.kind === 'internal-laptop' || volume.kind === 'internal-desktop' || volume.isNetwork)
    return 'unassigned';
  if (!inspection.readable) return volume.kind === 'sd-card' ? 'source-candidate' : 'unassigned';
  if (volume.kind === 'sd-card') return 'source-candidate';
  if (cameraFoldersOf(inspection.rootNames).length === 0) return 'unassigned';
  // Camera folders next to many ordinary folders mean a general-purpose drive (a working SSD that
  // once received a DCIM copy), not a card: it must stay usable as a destination.
  return userFolderCount(inspection.rootNames) >= GENERAL_PURPOSE_FOLDERS
    ? 'unassigned'
    : 'source-candidate';
}

export interface DeviceServiceOptions {
  provider: PlatformProvider;
  inspect?: VolumeInspector;
  identity?: { store: IdentityStore; hashHex: HashHex };
  nowIso?: () => string;
}

export interface DeviceService {
  /** First listing, then watch for changes. */
  start(): Promise<void>;
  stop(): void;
  /** Re-lists volumes and emits events for what changed (calls are serialized). */
  refresh(): Promise<void>;
  list(): DeviceEntry[];
  on(listener: (e: DeviceEvent) => void): () => void;
  /** Mount paths of every candidate source (cards): the write guard's protected set. */
  sourcePaths(): string[];
  readonly writeGuard: WriteGuard;
  /** Fingerprints a candidate source (read-only) and recognizes it against the identity store. */
  identifyCard(
    volumeKey: string,
  ): Promise<{ identity: CardIdentity; decision: RecognitionDecision }>;
  clones(): DriveClone[];
}

const entryKey = (v: VolumeInfo): string => `${v.volumeKey}|${v.mountPath}|${v.volumeUuid ?? ''}`;

export function createDeviceService(opts: DeviceServiceOptions): DeviceService {
  const inspect = opts.inspect ?? defaultInspector;
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  let entries = new Map<string, DeviceEntry>();
  let clones: DriveClone[] = [];
  const listeners = new Set<(e: DeviceEvent) => void>();
  let watch: WatchHandle | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  const emit = (e: DeviceEvent): void => {
    for (const l of listeners) l(e);
  };
  const leave = (e: DeviceEntry): void => {
    if (e.role === 'source-candidate') emit({ type: 'source-removed', entry: e });
    else if (e.role === 'destination') emit({ type: 'destination-disconnected', entry: e });
  };
  const enter = (e: DeviceEntry): void => {
    if (e.role === 'source-candidate') emit({ type: 'source-inserted', entry: e });
    else if (e.role === 'destination') {
      const clone = clones.find((c) => c.volumeKeys.includes(e.volume.volumeKey)) ?? null;
      emit({ type: 'destination-connected', entry: e, clone });
    }
  };

  async function refreshOnce(): Promise<void> {
    const volumes = await opts.provider.listVolumes();
    const inspected = await Promise.all(
      volumes.map(async (volume): Promise<[string, DeviceEntry]> => {
        const ins = await inspect(volume.mountPath);
        const prev = entries.get(entryKey(volume));
        const role = assignRole(volume, ins);
        const keepCard = prev?.role === role ? prev.card : null;
        return [
          entryKey(volume),
          {
            volume,
            role,
            drive: ins.drive,
            cameraFolders: cameraFoldersOf(ins.rootNames),
            ready: ins.readable,
            error: ins.error,
            card: keepCard,
          },
        ];
      }),
    );
    const next = new Map(inspected); // provider order
    clones = detectDriveClones(
      [...next.values()].flatMap((e) =>
        e.drive === null ? [] : [{ volume: e.volume, drive: e.drive }],
      ),
    );
    const old = entries;
    entries = next;
    const same = (a: DeviceEntry, b: DeviceEntry): boolean =>
      a.role === b.role && a.drive?.driveId === b.drive?.driveId;
    for (const [k, e] of old) {
      const n = next.get(k);
      if (n === undefined || !same(e, n)) leave(e);
    }
    for (const [k, e] of next) {
      const o = old.get(k);
      if (o === undefined || !same(o, e)) enter(e);
    }
  }

  const refresh = async (): Promise<void> => {
    if (running !== null) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        // `again` is set by calls that arrive while a refresh runs.
        const pendingAgain = (): boolean => again;
        do {
          again = false;
          await refreshOnce();
        } while (pendingAgain());
      } finally {
        running = null;
      }
    })();
    return running;
  };

  const sourcePaths = (): string[] =>
    [...entries.values()]
      .filter((e) => e.role === 'source-candidate')
      .map((e) => e.volume.mountPath);

  return {
    async start() {
      await refresh();
      watch ??= opts.provider.watchVolumes(() => {
        void refresh().catch(() => undefined); // a failed listing is retried on the next change/poll
      });
    },
    stop() {
      watch?.close();
      watch = null;
    },
    refresh,
    list: () => [...entries.values()],
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sourcePaths,
    writeGuard: createWriteGuard(sourcePaths),
    clones: () => [...clones],
    async identifyCard(volumeKey) {
      if (opts.identity === undefined)
        throw new DitError('DEPENDENCY_MISSING', 'No identity store configured', {});
      const entry = [...entries.values()].find((e) => e.volume.volumeKey === volumeKey);
      if (entry?.role !== 'source-candidate') {
        throw new DitError('NOT_FOUND', 'No inserted card with this volume key', { volumeKey });
      }
      const root = entry.volume.mountPath;
      const files = await listCardFiles(root);
      const osPath = new Map(files.map((f) => [f.relPath, f.osRelPath]));
      const result = await computeCardFingerprint({
        volume: entry.volume,
        entries: files,
        readHead: (rel, max) => readFileHead(root, osPath.get(rel) ?? rel, max),
        hashHex: opts.identity.hashHex,
      });
      const connectedCardIds = new Set<CardId>(
        [...entries.values()].flatMap((e) =>
          e === entry || e.card === null ? [] : [e.card.cardId],
        ),
      );
      const out = recognizeAndRecord(opts.identity.store, result, {
        connectedCardIds,
        nowIso: nowIso(),
      });
      entry.card = out.identity;
      return out;
    },
  };
}
