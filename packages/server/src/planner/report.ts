import nodePath from 'node:path';
import type {
  DeviceKind,
  Plan,
  PlanAccounting,
  PlanAdoption,
  PlanCalibration,
  PlanCamera,
  PlanDestination,
  PlanDiff,
  PlanExcludeReason,
  PlanIssue,
  PlanIssueCode,
  PlanIssueSeverity,
  PlanItem,
  PlanSource,
  PlanSpace,
  PlanTreeEntry,
  ProjectSettings,
} from '@dit/shared';
import { DitError } from '../errors/index.js';
import { checkPathLength, foldKey } from '../naming/index.js';
import { isoUtcToMs, selectCalibrationSamples } from '../time/index.js';
import { overlapsSource } from './analyze-destinations.js';
import type { PlanBasis } from './types.js';

const GIB = 1024 ** 3;
/** FAT32/FAT16 cannot hold a file of 4 GiB or more. */
export const FAT_MAX_FILE_BYTES = 4 * GIB - 1;
const MB = 1_000_000;
const SOURCE_SPEED = 150 * MB;
const DEST_SPEED: Record<DeviceKind, number> = {
  'sd-card': 90 * MB,
  ssd: 400 * MB,
  hdd: 160 * MB,
  'internal-laptop': 500 * MB,
  'internal-desktop': 500 * MB,
  network: 80 * MB,
  'disk-image': 300 * MB,
  unknown: 120 * MB,
};
const EXCLUDE_REASONS: PlanExcludeReason[] = [
  'junk',
  'system',
  'proxy',
  'thumbnail',
  'user-excluded',
  'os-metadata',
  'other-project',
];

/** Space margin per destination: max(2 % of the needed bytes, 2 GiB), only when something is written. */
export function spaceMargin(neededBytes: number): number {
  return neededBytes === 0 ? 0 : Math.max(Math.ceil(neededBytes * 0.02), 2 * GIB);
}

type Report = Pick<
  Plan,
  | 'sources'
  | 'destinations'
  | 'tree'
  | 'diff'
  | 'inbox'
  | 'exclusions'
  | 'cameras'
  | 'calibration'
  | 'space'
  | 'adoption'
  | 'physicalCopies'
  | 'warnings'
  | 'blockers'
  | 'accounting'
  | 'estimate'
  | 'approvable'
>;

function accountingOf(sourceId: string | null, items: readonly PlanItem[]): PlanAccounting {
  const excludedByReason = Object.fromEntries(EXCLUDE_REASONS.map((r) => [r, 0])) as Record<
    PlanExcludeReason,
    number
  >;
  const a: PlanAccounting = {
    sourceId,
    total: items.length,
    copy: 0,
    conflict: 0,
    alreadyPresent: 0,
    duplicate: 0,
    inbox: 0,
    excluded: 0,
    excludedByReason,
    bytesToCopy: 0,
    closes: false,
  };
  for (const it of items) {
    if (it.action === 'copy') a.copy++;
    else if (it.action === 'conflict') a.conflict++;
    else if (it.action === 'already-present') a.alreadyPresent++;
    else if (it.action === 'duplicate') a.duplicate++;
    else if (it.action === 'inbox') a.inbox++;
    else {
      a.excluded++;
      excludedByReason[it.excludeReason ?? 'user-excluded']++;
    }
    if (it.action === 'copy' || it.action === 'conflict') a.bytesToCopy += it.sizeBytes;
  }
  a.closes =
    a.copy + a.conflict + a.alreadyPresent + a.duplicate + a.inbox + a.excluded === a.total;
  if (!a.closes) {
    throw new DitError('INTERNAL', 'Plan accounting does not balance', {
      sourceId,
      total: a.total,
    });
  }
  return a;
}

export function buildReport(
  basis: PlanBasis,
  project: ProjectSettings,
  items: readonly PlanItem[],
  cameras: PlanCamera[],
  renamedLabels: number,
): Report {
  const warnings: PlanIssue[] = [];
  const blockers: PlanIssue[] = [];
  const issue = (
    severity: PlanIssueSeverity,
    code: PlanIssueCode,
    message: string,
    ref: { sourceId?: string; destinationId?: string; itemIds?: string[] } = {},
  ): void => {
    (severity === 'blocking' ? blockers : warnings).push({
      code,
      severity,
      message,
      sourceId: ref.sourceId ?? null,
      destinationId: ref.destinationId ?? null,
      itemIds: ref.itemIds ?? [],
    });
  };
  const ids = (pred: (it: PlanItem) => boolean): string[] =>
    items.filter(pred).map((i) => i.itemId);
  const writes = (it: PlanItem, did: string): boolean =>
    it.targets.some((t) => t.destinationId === did && t.state !== 'existing');

  // ---- sources --------------------------------------------------------------------------------------
  if (basis.sources.length === 0) issue('blocking', 'no-sources', 'No source selected');
  const sourceOfItem = new Map(items.map((i) => [i.itemId, i.sourceId]));
  const sources: PlanSource[] = basis.sources.map((s) => {
    const sid = s.input.sourceId;
    const mine = items.filter((i) => i.sourceId === sid && i.action !== 'excluded');
    const dupOf = new Set(
      mine.map((i) => (i.duplicateOf === null ? null : (sourceOfItem.get(i.duplicateOf) ?? null))),
    );
    const cloneOf =
      mine.length > 0 && mine.every((i) => i.action === 'duplicate') && dupOf.size === 1
        ? ([...dupOf][0] ?? null)
        : null;
    const allRegistered = mine.length > 0 && mine.every((i) => i.action === 'already-present');
    const looksLikeArchive = s.hasDriveJson || allRegistered;
    if (looksLikeArchive)
      issue(
        'warning',
        'archive-drive-source',
        'This source looks like an archive drive, not a card',
        { sourceId: sid },
      );
    if (cloneOf !== null)
      issue(
        'warning',
        'clone-card',
        `Every file of this source is already on source ${cloneOf} (clone card)`,
        { sourceId: sid },
      );
    if (s.scanIssues.length > 0)
      issue(
        'warning',
        'scan-errors',
        `${String(s.scanIssues.length)} entries could not be read while scanning`,
        { sourceId: sid },
      );
    return {
      sourceId: sid,
      kind: s.input.kind,
      root: s.input.root,
      label: s.input.label,
      cardId: s.input.cardId,
      generation: s.input.generation,
      fingerprint: s.input.fingerprint,
      listingHash: s.listingHash,
      fileCount: s.entries.length,
      totalBytes: s.entries.reduce((a, e) => a + e.sizeBytes, 0),
      looksLikeArchive,
      cloneOf,
      scanIssues: s.scanIssues,
      skippedOs: s.skippedOs,
    };
  });

  // ---- destinations, preflight -----------------------------------------------------------------------
  if (basis.destinations.length === 0)
    issue('blocking', 'no-destinations', 'No destination selected');
  const seen = new Set<string>();
  const space: PlanSpace[] = [];
  const diff: PlanDiff[] = [];
  const tree: PlanTreeEntry[] = [];
  const adoption: PlanAdoption[] = [];
  const sourceRoots = basis.sources.map((s) => s.input.root);
  const destinations: PlanDestination[] = basis.destinations.map((d) => {
    const info = d.info;
    const did = info.destinationId;
    const ref = { destinationId: did };
    if (seen.has(did) || [...seen].some((x) => x === did))
      issue('blocking', 'duplicate-destination', 'The same drive is selected twice', ref);
    seen.add(did);
    if (overlapsSource(info, d.projectFolder, sourceRoots))
      issue(
        'blocking',
        'destination-is-source',
        'The destination is the card itself or lies on a source',
        ref,
      );
    if (info.readOnly)
      issue('blocking', 'destination-read-only', 'The destination is read-only', ref);
    if (d.writeTest !== null && !d.writeTest.ok)
      issue('blocking', 'write-test-failed', `Write test failed: ${d.writeTest.error ?? ''}`, ref);
    if (info.fsType === 'ntfs')
      issue(
        'warning',
        'fs-compat-ntfs',
        'NTFS is read-only on macOS by default; exFAT is recommended for drives used on both systems',
        ref,
      );
    if (info.fsType === 'apfs' || info.fsType === 'hfs+')
      issue(
        'warning',
        'fs-compat-apple',
        `${info.fsType.toUpperCase()} cannot be read on Windows; exFAT is recommended for drives used on both systems`,
        ref,
      );
    if (info.cloudSyncFolder !== null)
      issue(
        'warning',
        'cloud-sync-folder',
        `The destination is inside a cloud-sync folder (${info.cloudSyncFolder}); the sync client may move or replace files after verification`,
        ref,
      );
    if (info.isNetwork)
      issue(
        'warning',
        'network-destination',
        'Network destination: slower, file locks possible; the registry stays local',
        ref,
      );
    if (d.projectFolderState === 'adopted')
      issue(
        'info',
        'project-folder-adopted',
        `Existing folder "${d.projectFolder}" adopted: matching files are reused, nothing is moved`,
        ref,
      );
    if (d.renamedFrom !== null)
      issue(
        'info',
        'project-folder-renamed',
        `Project folder found as "${d.projectFolder}" (renamed manually)`,
        ref,
      );
    if (d.collidedWith !== null)
      issue(
        'warning',
        'project-folder-collision',
        `"${d.collidedWith}" belongs to another project; using "${d.projectFolder}"`,
        ref,
      );

    const isFat = info.fsType === 'fat32' || info.fsType === 'fat16';
    const tooLarge = isFat ? ids((it) => writes(it, did) && it.sizeBytes > FAT_MAX_FILE_BYTES) : [];
    if (tooLarge.length > 0)
      issue(
        'blocking',
        'fs-file-too-large',
        `${String(tooLarge.length)} files of 4 GB or more cannot be written to ${info.fsType.toUpperCase()}`,
        { ...ref, itemIds: tooLarge },
      );
    const longPaths = ids((it) =>
      it.targets.some(
        (t) =>
          t.destinationId === did &&
          t.state !== 'existing' &&
          checkPathLength(nodePath.join(info.root, t.relPath)).tooLong,
      ),
    );
    if (longPaths.length > 0)
      issue(
        'warning',
        'long-path',
        `${String(longPaths.length)} paths exceed 240 characters (Windows tools may fail)`,
        { ...ref, itemIds: longPaths },
      );
    for (const code of ['registry-file-missing', 'destination-copy-differs'] as const) {
      const hit = Object.values(basis.items)
        .filter((b) => b.destinationNotes.some((n) => n.destinationId === did && n.code === code))
        .map((b) => b.itemId);
      if (hit.length > 0)
        issue(
          'warning',
          code,
          code === 'registry-file-missing'
            ? 'Registered copies are missing on the drive; they are copied again'
            : 'Copies on the drive differ from the source; they are copied again under a new name',
          { ...ref, itemIds: hit },
        );
    }

    const cnt = {
      new: { files: 0, bytes: 0 },
      existing: { files: 0, bytes: 0 },
      conflicts: { files: 0, bytes: 0 },
    };
    const folders = new Map<string, PlanTreeEntry>();
    let matched = 0;
    for (const it of items) {
      for (const t of it.targets) {
        if (t.destinationId !== did) continue;
        const bucket =
          t.state === 'new' ? cnt.new : t.state === 'existing' ? cnt.existing : cnt.conflicts;
        bucket.files++;
        bucket.bytes += it.sizeBytes;
        if (t.state === 'existing' && foldKey(t.relPath).startsWith(`${foldKey(d.projectFolder)}/`))
          matched++;
        const segs = t.relPath.split('/').slice(0, -1);
        for (let k = 1; k <= segs.length; k++) {
          const path = segs.slice(0, k).join('/');
          const e = folders.get(path) ?? {
            destinationId: did,
            path,
            files: 0,
            bytes: 0,
            newFiles: 0,
            newBytes: 0,
          };
          e.files++;
          e.bytes += it.sizeBytes;
          if (t.state !== 'existing') {
            e.newFiles++;
            e.newBytes += it.sizeBytes;
          }
          folders.set(path, e);
        }
      }
    }
    tree.push(...[...folders.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
    diff.push({ destinationId: did, ...cnt });
    const neededBytes = cnt.new.bytes + cnt.conflicts.bytes;
    const marginBytes = spaceMargin(neededBytes);
    const requiredBytes = neededBytes + marginBytes;
    const sufficient = info.freeBytes >= requiredBytes;
    space.push({
      destinationId: did,
      neededBytes,
      marginBytes,
      requiredBytes,
      freeBytes: info.freeBytes,
      sufficient,
    });
    if (!sufficient)
      issue(
        'blocking',
        'insufficient-space',
        `Needs ${String(requiredBytes)} bytes (incl. margin), ${String(info.freeBytes)} free`,
        ref,
      );
    if (d.projectFolderState !== 'new') {
      const presentPaths = new Set(
        items.flatMap((it) =>
          it.targets
            .filter((t) => t.destinationId === did && t.state === 'existing')
            .map((t) => foldKey(t.relPath)),
        ),
      );
      const unmatched = d.existingFiles
        .filter((f) => !presentPaths.has(foldKey(f.relPath)))
        .map((f) => f.relPath);
      adoption.push({
        destinationId: did,
        folderRelPath: d.projectFolder,
        state: d.projectFolderState,
        projectJsonFound: d.projectJsonFound,
        existingFiles: d.existingFiles.length,
        matchedFiles: matched,
        unmatchedExisting: unmatched.slice(0, 50),
        unmatchedTotal: unmatched.length,
        proposal: d.projectJsonFound
          ? ['Use the existing project folder']
          : [
              'Use the existing folder as the project folder',
              'Create _DIT/project.json with the project id',
              'Leave unmatched files where they are',
            ],
      });
    }
    return {
      destinationId: did,
      root: info.root,
      fsType: info.fsType,
      deviceKind: info.deviceKind ?? 'unknown',
      freeBytes: info.freeBytes,
      readOnly: info.readOnly,
      isNetwork: info.isNetwork,
      physicalDiskKey: info.physicalDiskKey,
      cloudSyncFolder: info.cloudSyncFolder,
      isSourceVolume: info.isSourceVolume,
      projectFolder: d.projectFolder,
      projectFolderState: d.projectFolderState,
      writeTest: d.writeTest,
    };
  });

  // Physical copies: two volumes of one disk are not a backup and count once.
  const disks = new Map<string, string[]>();
  for (const d of destinations) {
    const key = d.physicalDiskKey ?? `dest:${d.destinationId}`;
    disks.set(key, [...(disks.get(key) ?? []), d.destinationId]);
  }
  for (const list of disks.values()) {
    if (list.length > 1)
      issue(
        'warning',
        'same-physical-disk',
        `Destinations ${list.join(', ')} are on the same physical drive: not a backup, they count as one copy`,
      );
  }
  const physicalCopies = disks.size;
  if (destinations.length > 0 && physicalCopies < project.requiredCopies)
    issue(
      'warning',
      'too-few-copies',
      `Only ${String(physicalCopies)} physical copies (required ${String(project.requiredCopies)}): the card will not be safe to format`,
    );

  // ---- items ------------------------------------------------------------------------------------------
  const inboxOpen = ids((it) => it.action === 'inbox');
  if (inboxOpen.length > 0)
    issue(
      'blocking',
      'inbox-unresolved',
      `${String(inboxOpen.length)} files need a day, "Unsorted" or another project before approval`,
      { itemIds: inboxOpen },
    );
  const active = (it: PlanItem): boolean => it.action !== 'excluded';
  const pushIf = (
    sev: PlanIssueSeverity,
    code: PlanIssueCode,
    list: string[],
    msg: string,
  ): void => {
    if (list.length > 0) issue(sev, code, `${String(list.length)} ${msg}`, { itemIds: list });
  };
  pushIf(
    'warning',
    'possibly-corrupt',
    ids((it) => active(it) && it.flags.includes('possibly-corrupt')),
    'files are empty or unfinished; copied anyway, marked possibly corrupt',
  );
  pushIf(
    'warning',
    'low-confidence-time',
    ids(
      (it) =>
        active(it) &&
        it.groupPrimary &&
        it.time !== null &&
        it.time.utc !== null &&
        it.time.confidence === 'low',
    ),
    'files have a low-confidence capture time',
  );
  pushIf(
    'info',
    'burst-sequence',
    ids(
      (it) =>
        active(it) &&
        it.groupPrimary &&
        it.groupKind !== null &&
        basis.sources.some((s) =>
          s.groups.some(
            (g) =>
              g.flags.includes('burst-sequence') &&
              `${s.input.sourceId}:${g.groupId}` === it.groupId,
          ),
        ),
    ),
    'files belong to burst/timelapse sequences',
  );
  pushIf(
    'info',
    'structured-clip',
    ids((it) => active(it) && it.groupKind === 'structured-clip' && it.groupPrimary),
    'structured clips are copied as a unit',
  );
  pushIf(
    'warning',
    'name-conflicts',
    ids((it) => it.action === 'conflict'),
    'files collide with different content at the destination; a suffix is added',
  );
  pushIf(
    'warning',
    'source-read-errors',
    ids((it) => active(it) && it.notes.some((n) => n.startsWith('read error'))),
    'files could not be read while planning',
  );
  pushIf(
    'info',
    'sanitized-names',
    ids(
      (it) =>
        active(it) &&
        it.notes.some((n) => !n.startsWith('read error') && !n.startsWith('metadata')),
    ),
    'names were sanitized for Windows/macOS',
  );
  if (renamedLabels > 0)
    issue(
      'info',
      'camera-labels-renamed',
      'A second body of the same model appeared: labels were made distinct (e.g. A7IV-A, A7IV-B)',
    );
  for (const g of basis.gps) {
    if (project.cameraClocks.some((c) => c.cameraKey === g.cameraKey)) continue;
    issue(
      g.consistent ? 'info' : 'warning',
      'gps-calibration',
      g.consistent
        ? `Camera clock of ${g.cameraKey} calibrated from GPS (${String(g.offsetMinutes)} min)`
        : `GPS samples of ${g.cameraKey} disagree; not applied`,
    );
  }

  // ---- calibration samples ------------------------------------------------------------------------------
  const primaries = items.filter((it) => active(it) && it.groupPrimary && it.time !== null);
  const picked = selectCalibrationSamples(
    primaries.map((it) => ({
      cameraKey: it.cameraKey,
      timeMs: it.time?.utc == null ? null : isoUtcToMs(it.time.utc),
      hasGps: it.time?.source === 'gps',
      it,
    })),
  );
  const calibration: PlanCalibration[] = [...picked.entries()].map(([key, list]) => {
    const cam = cameras.find((c) => c.cameraKey === key);
    return {
      cameraKey: key,
      label: cam?.label ?? 'Unknown',
      clock: cam?.clock ?? null,
      samples: list.map(({ it }) => ({
        itemId: it.itemId,
        relPath: it.relPath,
        local: it.time?.local ?? null,
        utc: it.time?.utc ?? null,
        source: it.time?.source ?? null,
        confidence: it.time?.confidence ?? 'none',
        thumbnailId: it.thumbnailId,
      })),
    };
  });

  // ---- accounting and estimate ----------------------------------------------------------------------
  const total = accountingOf(null, items);
  const bySource = sources.map((s) =>
    accountingOf(
      s.sourceId,
      items.filter((i) => i.sourceId === s.sourceId),
    ),
  );
  const toWrite = items.filter((it) => it.targets.some((t) => t.state !== 'existing'));
  const bytesToRead = toWrite.reduce((a, it) => a + it.sizeBytes, 0);
  const bytesToWrite = items.reduce(
    (a, it) => a + it.targets.filter((t) => t.state !== 'existing').length * it.sizeBytes,
    0,
  );
  const destSpeeds = destinations
    .filter((d) => toWrite.some((it) => writes(it, d.destinationId)))
    .map((d) => basis.speeds.destinationBytesPerSec?.[d.destinationId] ?? DEST_SPEED[d.deviceKind]);
  const throughput = Math.min(basis.speeds.sourceBytesPerSec ?? SOURCE_SPEED, ...destSpeeds);
  const seconds =
    bytesToRead === 0 ? 0 : Math.ceil((bytesToRead / throughput) * 1.1 + toWrite.length * 0.005);

  return {
    sources,
    destinations,
    tree,
    diff,
    inbox: ids((it) => it.inbox !== null && it.action !== 'excluded'),
    exclusions: items
      .filter((it) => it.action === 'excluded')
      .map((it) => ({
        itemId: it.itemId,
        relPath: it.relPath,
        reason: it.excludeReason ?? 'user-excluded',
      })),
    cameras,
    calibration,
    space,
    adoption,
    physicalCopies,
    warnings,
    blockers,
    accounting: { total, bySource },
    estimate: { seconds, files: toWrite.length, bytesToRead, bytesToWrite },
    approvable: blockers.length === 0,
  };
}
