import type {
  CameraClock,
  DiffOutcome,
  DriveId,
  ExcludedEntry,
  InboxEntry,
  InboxTarget,
  IsoUtc,
  ApiPlan,
  ApiPlanCamera,
  PlanDay,
  ApiPlanEdit,
  PlanId,
  ApiPlanItem,
  PlanTreeNode,
  ProjectSettings,
} from '@dit/shared';
import type { CatalogFile, MockDestinationDef, MockSourceDef } from './devices.js';
import { hashString, mockHex } from './rng.js';
import { dayLabel, euroDate, localIn, monthLabel, projectDay } from './time.js';

const CAMERA_INFO: Record<string, { model: string; label: string; serial: string | null }> = {
  'sony-a6400-3471': { model: 'Sony ILCE-6400', label: 'A6400', serial: '3471882' },
  'gopro-hero12-c34': { model: 'GoPro HERO12 Black', label: 'HERO12', serial: 'C3471325087431' },
  'dji-fc8482': { model: 'DJI FC8482 (Mini 4 Pro)', label: 'MINI4PRO', serial: null },
};

const PLAUSIBLE_FROM = Date.parse('2010-01-01T00:00:00Z');
const CATEGORY_FOLDER = {
  photo: 'Photos',
  video: 'Videos',
  audio: 'Audio',
  other: 'Other',
} as const;

/** Mutable user decisions applied on top of the catalog; the plan is recomputed from scratch each time. */
export interface PlanEditsState {
  dayOverrides: Map<string, string>; // groupKey → day
  inbox: Map<string, InboxTarget>; // groupKey → decision
  excluded: Set<string>; // catalog key
  labels: Map<string, string>; // cameraKey → label
  offsets: Map<string, number>; // cameraKey → minutes
}

export interface MockPlanInput {
  planId: PlanId;
  createdAt: IsoUtc;
  project: ProjectSettings;
  sources: MockSourceDef[];
  destinations: MockDestinationDef[];
  edits: PlanEditsState;
  /** catalog key → per-drive pre-existing state */
  existing: (file: CatalogFile, driveId: DriveId) => DiffOutcome;
  duplicateKeys: Set<string>;
}

export function emptyEdits(): PlanEditsState {
  return {
    dayOverrides: new Map(),
    inbox: new Map(),
    excluded: new Set(),
    labels: new Map(),
    offsets: new Map(),
  };
}

export function applyEdits(
  state: PlanEditsState,
  edits: ApiPlanEdit[],
  items: ApiPlanItem[],
): void {
  const groupOf = new Map(items.map((i) => [i.itemId, i.groupId]));
  const groups = (refs: { itemIds?: string[] | undefined; groupIds?: string[] | undefined }) => {
    const out = new Set(refs.groupIds ?? []);
    for (const id of refs.itemIds ?? []) out.add(groupOf.get(id) ?? id);
    return out;
  };
  for (const e of edits) {
    switch (e.op) {
      case 'move-to-day':
        for (const g of groups(e.refs)) state.dayOverrides.set(g, e.day);
        break;
      case 'set-camera-label':
        state.labels.set(e.cameraKey, e.label);
        break;
      case 'set-camera-offset':
        state.offsets.set(e.cameraKey, e.offsetMinutes);
        break;
      case 'exclude':
        for (const id of e.refs.itemIds ?? []) state.excluded.add(id);
        for (const g of e.refs.groupIds ?? [])
          for (const i of items) if (i.groupId === g) state.excluded.add(i.itemId);
        break;
      case 'include':
        for (const id of e.refs.itemIds ?? []) state.excluded.delete(id);
        break;
      case 'assign-inbox':
        for (const g of groups(e.refs)) state.inbox.set(g, e.target);
        break;
    }
  }
}

function clockFor(project: ProjectSettings, edits: PlanEditsState, cameraKey: string): CameraClock {
  const o = edits.offsets.get(cameraKey);
  if (o !== undefined) return { cameraKey, offsetMinutes: o, source: 'user' };
  return (
    project.cameraClocks.find((c) => c.cameraKey === cameraKey) ?? {
      cameraKey,
      offsetMinutes: 0,
      source: 'default',
    }
  );
}

function thumbId(f: CatalogFile): string | null {
  if (f.role !== 'primary' || f.name.endsWith('.JPG')) return null;
  return `m-${f.category}-${String(hashString(f.key) % 100000)}`;
}

export function buildMockPlan(input: MockPlanInput): ApiPlan {
  const { project, edits } = input;
  const zone = project.zones[0]?.zone ?? 'UTC';
  const items: ApiPlanItem[] = [];
  const excluded: ExcludedEntry[] = [];
  const duplicates: ApiPlan['duplicates'] = [];
  const inbox: InboxEntry[] = [];
  const accounting: ApiPlan['accounting'] = [];
  const driveIds = input.destinations
    .map((d) => d.destination.driveId)
    .filter((d): d is DriveId => d !== null);

  for (const src of input.sources) {
    const acc = {
      cardTotal: src.catalog.length,
      toCopy: 0,
      alreadyPresent: 0,
      duplicates: 0,
      excluded: 0,
      inbox: 0,
    };
    for (const f of src.catalog) {
      const vk = src.source.volume.volumeKey;
      if (f.exclude) {
        excluded.push({
          sourceVolumeKey: vk,
          sourcePath: f.sourcePath,
          sizeBytes: f.size,
          reason: f.exclude.reason,
          detail: f.exclude.detail,
          itemId: null,
        });
        acc.excluded += 1;
        continue;
      }
      if (input.duplicateKeys.has(f.key)) {
        duplicates.push({
          sourceVolumeKey: vk,
          sourcePath: f.sourcePath,
          sizeBytes: f.size,
          duplicateOf: `T7 Shield 2TB:Trip - Lisbon - November 2026/Videos/Day 03 - 06.11.2026/${f.name}`,
        });
        acc.duplicates += 1;
        continue;
      }
      const itemId = f.key;
      const inboxDecision = input.edits.inbox.get(f.groupKey);
      if (edits.excluded.has(itemId) || inboxDecision?.kind === 'other-project') {
        excluded.push({
          sourceVolumeKey: vk,
          sourcePath: f.sourcePath,
          sizeBytes: f.size,
          reason: 'user-excluded',
          detail:
            inboxDecision?.kind === 'other-project'
              ? 'Assigned to another project'
              : 'Excluded in plan preview',
          itemId,
        });
        acc.excluded += 1;
        continue;
      }
      const clock = clockFor(project, edits, f.cameraKey);
      const info = CAMERA_INFO[f.cameraKey];
      const label = edits.labels.get(f.cameraKey) ?? info?.label ?? f.cameraKey;
      const plausible = f.cameraClockMs !== null && f.cameraClockMs >= PLAUSIBLE_FROM;
      const utcMs =
        plausible && f.cameraClockMs !== null
          ? f.cameraClockMs - clock.offsetMinutes * 60_000
          : null;
      const local = utcMs !== null ? localIn(utcMs, zone) : null;
      let day = local !== null ? projectDay(local, project.dayCutoff) : null;
      let inboxReason: InboxEntry['reason'] | null = null;
      if (day === null) inboxReason = 'no-time';
      else if (day < project.startDate) inboxReason = 'before-project';
      else if (project.endDate !== null && day > project.endDate) inboxReason = 'after-project';
      const override = edits.dayOverrides.get(f.groupKey);
      let unsorted = false;
      if (override !== undefined) {
        day = override;
        inboxReason = null;
      } else if (inboxReason !== null && inboxDecision) {
        if (inboxDecision.kind === 'day') day = inboxDecision.day;
        else unsorted = true;
        inboxReason = null;
      }
      const inInbox = inboxReason !== null;
      if (inInbox) {
        inbox.push({
          itemId,
          reason: inboxReason ?? 'no-time',
          suggestion:
            inboxReason === 'before-project' && day !== null ? `Day 00 - ${euroDate(day)}` : null,
        });
        acc.inbox += 1;
      }
      const stamp =
        local !== null
          ? `${local.slice(0, 10).replaceAll('-', '')}_${local.slice(11).replaceAll(':', '')}`
          : null;
      const fileName =
        project.renameFiles && stamp !== null ? `${stamp}_${label}_${f.name}` : f.name;
      const folder = unsorted
        ? 'Unsorted'
        : day !== null
          ? `${CATEGORY_FOLDER[f.category]}/${dayLabel(day, project.startDate)}`
          : null;
      const diff = driveIds.map((driveId) => {
        const outcome = input.existing(f, driveId);
        return {
          driveId,
          outcome,
          existingPath: outcome === 'new' ? null : `${folder ?? ''}/${fileName}`,
        };
      });
      const warnings: string[] = [];
      if (diff.some((d) => d.outcome === 'conflict'))
        warnings.push(
          `Name taken by different content — will be written as ${fileName.replace(/(\.[^.]+)$/, '_1$1')}`,
        );
      if (f.confidence === 'none')
        warnings.push('Camera clock implausible (2000-01-01): clock reset after battery swap?');
      items.push({
        itemId,
        groupId: f.groupKey,
        sourceVolumeKey: vk,
        sourcePath: f.sourcePath,
        originalName: f.name,
        targetPath: inInbox || folder === null ? null : `${folder}/${fileName}`,
        sizeBytes: f.size,
        category: f.category,
        role: f.role,
        cameraKey: f.cameraKey,
        captureUtc: utcMs !== null ? (new Date(utcMs).toISOString() as IsoUtc) : null,
        captureLocal: local,
        timeSource: clock.source === 'user' && f.timeSource !== 'gps' ? 'user' : f.timeSource,
        timeConfidence: f.confidence,
        day: inInbox ? null : day,
        diff,
        thumbnailId: thumbId(f),
        warnings,
      });
      if (!inInbox) {
        if (diff.every((d) => d.outcome === 'existing')) acc.alreadyPresent += 1;
        else acc.toCopy += 1;
      }
    }
    const sum = acc.toCopy + acc.alreadyPresent + acc.duplicates + acc.excluded + acc.inbox;
    accounting.push({
      sourceVolumeKey: src.source.volume.volumeKey,
      ...acc,
      balanced: sum === acc.cardTotal,
    });
  }

  const placed = items.filter((i) => i.targetPath !== null);
  const folderName = `Trip - ${project.name} - ${project.monthLabel ?? monthLabel(project.startDate)}`;
  const slowestRead = Math.min(...input.sources.map((s) => s.readSpeed));

  const destinations: ApiPlan['destinations'] = input.destinations.flatMap((d) => {
    const driveId = d.destination.driveId;
    if (driveId === null) return [];
    let newFiles = 0,
      existingFiles = 0,
      conflicts = 0,
      requiredBytes = 0;
    for (const i of placed) {
      const o = i.diff.find((x) => x.driveId === driveId)?.outcome;
      if (o === 'existing') existingFiles += 1;
      else {
        requiredBytes += i.sizeBytes;
        if (o === 'conflict') conflicts += 1;
        else newFiles += 1;
      }
    }
    const marginBytes = Math.max(requiredBytes * 0.02, 2 * 1024 ** 3);
    const freeBytes = d.destination.volume?.freeBytes ?? 0;
    const rate = Math.min(slowestRead, d.writeSpeed);
    return [
      {
        driveId,
        name: d.destination.name,
        freeBytes,
        requiredBytes,
        marginBytes: Math.round(marginBytes),
        sufficient: d.destination.connected && freeBytes >= requiredBytes + marginBytes,
        estimatedSeconds: requiredBytes / rate + requiredBytes / d.verifySpeed / 4,
        newFiles,
        existingFiles,
        conflicts,
      },
    ];
  });

  const days = new Map<string, PlanDay>();
  for (const i of placed) {
    if (i.day === null) continue;
    const d = days.get(i.day) ?? {
      day: i.day,
      label: dayLabel(i.day, project.startDate),
      files: 0,
      bytes: 0,
      thumbnailIds: [],
    };
    d.files += 1;
    d.bytes += i.sizeBytes;
    if (i.thumbnailId !== null && d.thumbnailIds.length < 8) d.thumbnailIds.push(i.thumbnailId);
    days.set(i.day, d);
  }

  const cameraKeys = [...new Set(items.map((i) => i.cameraKey))];
  const cameras: ApiPlanCamera[] = cameraKeys.map((cameraKey) => {
    const info = CAMERA_INFO[cameraKey] ?? { model: cameraKey, label: cameraKey, serial: null };
    const camItems = items.filter(
      (i) =>
        i.cameraKey === cameraKey &&
        i.role === 'primary' &&
        i.captureLocal !== null &&
        i.thumbnailId !== null,
    );
    const step = Math.max(1, Math.floor(camItems.length / 4));
    const samples = camItems.filter((_, idx) => idx % step === Math.floor(step / 2)).slice(0, 4);
    return {
      cameraKey,
      label: edits.labels.get(cameraKey) ?? info.label,
      model: info.model,
      serial: info.serial,
      items: items.filter((i) => i.cameraKey === cameraKey).length,
      clock: clockFor(project, edits, cameraKey),
      samples: samples.map((s) => ({
        itemId: s.itemId,
        thumbnailId: s.thumbnailId,
        captureLocal: s.captureLocal ?? '',
        zone,
        originalName: s.originalName,
      })),
    };
  });

  const blockers: string[] = [];
  if (inbox.length > 0)
    blockers.push(`${String(inbox.length)} file(s) in the Inbox need a decision`);
  for (const d of destinations) {
    if (!d.sufficient) blockers.push(`Not enough space on ${d.name}`);
  }
  for (const a of accounting)
    if (!a.balanced) blockers.push(`Accounting does not close for ${a.sourceVolumeKey}`);

  const canonical = JSON.stringify({
    id: input.planId,
    items: items.map((i) => [i.itemId, i.targetPath, i.day]),
    excluded: excluded.length,
    cams: cameras.map((c) => [c.cameraKey, c.label, c.clock.offsetMinutes]),
  });

  return {
    planId: input.planId,
    planHash: mockHex(canonical, 64),
    state: 'draft',
    expiredReason: null,
    createdAt: input.createdAt,
    approvedAt: null,
    project,
    projectFolderName: folderName,
    sources: input.sources.map((s) => ({
      volumeKey: s.source.volume.volumeKey,
      cardId: s.source.card?.cardId ?? null,
      label:
        s.source.card?.shortLabel ??
        s.source.folderPath ??
        s.source.volume.label ??
        s.source.volume.volumeKey,
      fileCount: s.catalog.length,
      totalBytes: s.catalog.reduce((sum, f) => sum + f.size, 0),
    })),
    destinations,
    tree: buildTree(folderName, placed),
    items,
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    cameras,
    inbox,
    excluded,
    duplicates,
    lowConfidence: items
      .filter((i) => i.timeConfidence === 'low' || i.timeConfidence === 'none')
      .map((i) => i.itemId),
    accounting,
    blockers,
    approvable: blockers.length === 0,
    estimatedSeconds: Math.max(0, ...destinations.map((d) => d.estimatedSeconds)),
  };
}

function buildTree(rootName: string, items: ApiPlanItem[]): PlanTreeNode {
  const root: PlanTreeNode = {
    name: rootName,
    path: '',
    files: 0,
    bytes: 0,
    newFiles: 0,
    existingFiles: 0,
    conflicts: 0,
    children: [],
  };
  for (const i of items) {
    if (i.targetPath === null) continue;
    const parts = i.targetPath.split('/').slice(0, -1);
    const isNew = i.diff.some((d) => d.outcome === 'new');
    const isConflict = i.diff.some((d) => d.outcome === 'conflict');
    const isExisting = i.diff.every((d) => d.outcome === 'existing');
    let n = root;
    const chain = [root];
    let path = '';
    for (const p of parts) {
      path = path ? `${path}/${p}` : p;
      let c = n.children.find((x) => x.name === p);
      if (!c) {
        c = {
          name: p,
          path,
          files: 0,
          bytes: 0,
          newFiles: 0,
          existingFiles: 0,
          conflicts: 0,
          children: [],
        };
        n.children.push(c);
      }
      chain.push(c);
      n = c;
    }
    for (const c of chain) {
      c.files += 1;
      c.bytes += i.sizeBytes;
      if (isNew) c.newFiles += 1;
      if (isConflict) c.conflicts += 1;
      if (isExisting) c.existingFiles += 1;
    }
  }
  const sort = (n: PlanTreeNode) => {
    n.children.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}
