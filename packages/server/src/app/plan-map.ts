import nodePath from 'node:path';
import type {
  ApiPlan,
  ApiPlanEdit,
  DriveId,
  ExcludeReason,
  InboxEntry,
  Plan,
  PlanEdit,
  PlanEditTarget,
  PlanItem,
  PlanTreeNode,
  ProjectId,
} from '@dit/shared';

export type ApiPlanState = ApiPlan['state'];

export interface PlanMeta {
  state: ApiPlanState;
  expiredReason: string | null;
  /** sourceId (= volume key) → display label. */
  sourceLabels: Record<string, string>;
  driveNames: Record<string, string>;
}

/** `2026-11-02T14:30:12.000-08:00` → `2026-11-02T14:30:12` (wall clock in the project zone). */
export function wallClock(local: string | null | undefined): string | null {
  if (local === null || local === undefined) return null;
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/.exec(local);
  return m?.[1] ?? null;
}

const KEEP_IN_ITEMS = new Set<PlanItem['action']>(['copy', 'conflict', 'already-present', 'inbox']);

/** Project-relative folder tree with subtree totals (same on every destination). */
function buildTree(items: PlanItem[], rootName: string): PlanTreeNode {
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
  for (const it of items) {
    if (it.targetRelPath === null || !KEEP_IN_ITEMS.has(it.action) || it.action === 'inbox')
      continue;
    const dirs = nodePath.posix
      .dirname(it.targetRelPath)
      .split('/')
      .filter((s) => s !== '' && s !== '.');
    const nodes = [root];
    let cur = root;
    for (const seg of dirs) {
      const path = cur.path === '' ? seg : `${cur.path}/${seg}`;
      let next = cur.children.find((c) => c.name === seg);
      if (next === undefined) {
        next = {
          name: seg,
          path,
          files: 0,
          bytes: 0,
          newFiles: 0,
          existingFiles: 0,
          conflicts: 0,
          children: [],
        };
        cur.children.push(next);
      }
      nodes.push(next);
      cur = next;
    }
    for (const n of nodes) {
      n.files += 1;
      n.bytes += it.sizeBytes;
      if (it.action === 'already-present') n.existingFiles += 1;
      else if (it.action === 'conflict') n.conflicts += 1;
      else n.newFiles += 1;
    }
  }
  const sort = (n: PlanTreeNode): void => {
    n.children.sort((a, b) => a.name.localeCompare(b.name));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

function inboxReason(it: PlanItem): InboxEntry['reason'] {
  switch (it.inbox?.reason) {
    case 'pre-start':
      return 'before-project';
    case 'after-end':
      return 'after-project';
    default:
      return 'no-time';
  }
}

const EXCLUDE: readonly ExcludeReason[] = [
  'junk',
  'system',
  'proxy',
  'thumbnail',
  'user-excluded',
  'os-metadata',
];
const asExcludeReason = (r: string | null): ExcludeReason =>
  (EXCLUDE as readonly string[]).includes(r ?? '') ? (r as ExcludeReason) : 'user-excluded';

/** Domain plan (planner) → API contract plan (`PlanSchema`). */
export function toApiPlan(plan: Plan, meta: PlanMeta): ApiPlan {
  const projectFolder = plan.destinations[0]?.projectFolder ?? plan.project.name;
  const strip = (rel: string, destinationId: string): string => {
    const pf =
      plan.destinations.find((d) => d.destinationId === destinationId)?.projectFolder ??
      projectFolder;
    return rel.startsWith(`${pf}/`) ? rel.slice(pf.length + 1) : rel;
  };
  const items = plan.items.filter((it) => KEEP_IN_ITEMS.has(it.action));
  const days = new Map<string, ApiPlan['days'][number]>();
  for (const it of items) {
    if (it.day === null || it.action === 'inbox') continue;
    const d = days.get(it.day.isoDate) ?? {
      day: it.day.isoDate,
      label: it.day.label,
      files: 0,
      bytes: 0,
      thumbnailIds: [],
    };
    d.files += 1;
    d.bytes += it.sizeBytes;
    if (it.thumbnailId !== null && d.thumbnailIds.length < 8 && it.category !== 'other')
      d.thumbnailIds.push(it.thumbnailId);
    days.set(it.day.isoDate, d);
  }
  const estimate = plan.estimate.seconds;
  return {
    planId: plan.planId,
    planHash: plan.planHash,
    state: meta.state,
    expiredReason: meta.expiredReason,
    createdAt: plan.createdAtUtc,
    approvedAt: plan.approval?.approvedAtUtc ?? null,
    project: plan.project,
    projectFolderName: projectFolder,
    sources: plan.sources.map((s) => ({
      volumeKey: s.sourceId,
      cardId: s.cardId,
      label: meta.sourceLabels[s.sourceId] ?? s.label ?? s.sourceId,
      fileCount: s.fileCount,
      totalBytes: s.totalBytes,
    })),
    destinations: plan.destinations.map((d) => {
      const space = plan.space.find((s) => s.destinationId === d.destinationId);
      const diff = plan.diff.find((x) => x.destinationId === d.destinationId);
      return {
        driveId: d.destinationId as DriveId,
        name: meta.driveNames[d.destinationId] ?? d.destinationId,
        freeBytes: d.freeBytes,
        requiredBytes: space?.neededBytes ?? 0,
        marginBytes: space?.marginBytes ?? 0,
        sufficient: space?.sufficient ?? true,
        estimatedSeconds: estimate,
        newFiles: diff?.new.files ?? 0,
        existingFiles: diff?.existing.files ?? 0,
        conflicts: diff?.conflicts.files ?? 0,
      };
    }),
    tree: buildTree(plan.items, projectFolder),
    items: items.map((it) => ({
      itemId: it.itemId,
      groupId: it.groupId ?? it.itemId,
      sourceVolumeKey: it.sourceId,
      sourcePath: it.relPath,
      originalName: it.name,
      targetPath: it.action === 'inbox' ? null : it.targetRelPath,
      sizeBytes: it.sizeBytes,
      category: it.category,
      role: it.role,
      cameraKey: it.cameraKey || 'unknown',
      captureUtc: it.time?.utc ?? null,
      captureLocal: wallClock(it.time?.local),
      timeSource: it.time?.source ?? 'file-mtime',
      timeConfidence: it.time?.confidence ?? 'none',
      day: it.action === 'inbox' ? null : (it.day?.isoDate ?? null),
      diff: it.targets.map((t) => ({
        driveId: t.destinationId as DriveId,
        outcome: t.state,
        existingPath: t.state === 'existing' ? strip(t.relPath, t.destinationId) : null,
      })),
      thumbnailId: it.thumbnailId,
      warnings: it.notes,
    })),
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    cameras: plan.cameras.map((c) => {
      const cal = plan.calibration.find((x) => x.cameraKey === c.cameraKey);
      return {
        cameraKey: c.cameraKey || 'unknown',
        label: c.label || 'Camera',
        model: c.model ?? '',
        serial: c.serial,
        items: c.itemCount,
        clock: c.clock ?? {
          cameraKey: c.cameraKey || 'unknown',
          offsetMinutes: 0,
          source: 'default',
        },
        samples: (cal?.samples ?? []).flatMap((s) => {
          const local = wallClock(s.local);
          return local === null
            ? []
            : [
                {
                  itemId: s.itemId,
                  thumbnailId: s.thumbnailId,
                  captureLocal: local,
                  zone: plan.project.zones[0]?.zone ?? 'UTC',
                  originalName: nodePath.posix.basename(s.relPath),
                },
              ];
        }),
      };
    }),
    inbox: plan.items
      .filter((it) => it.action === 'inbox')
      .map((it) => ({
        itemId: it.itemId,
        reason: inboxReason(it),
        suggestion: it.inbox?.proposedDay?.label ?? null,
      })),
    excluded: plan.items
      .filter((it) => it.action === 'excluded')
      .map((it) => ({
        sourceVolumeKey: it.sourceId,
        sourcePath: it.relPath,
        sizeBytes: it.sizeBytes,
        reason: asExcludeReason(it.excludeReason),
        detail: it.reason ?? it.excludeReason ?? '',
        itemId:
          it.excludeReason === 'user-excluded' || it.excludeReason === 'other-project'
            ? it.itemId
            : null,
      })),
    duplicates: plan.items
      .filter((it) => it.action === 'duplicate')
      .map((it) => ({
        sourceVolumeKey: it.sourceId,
        sourcePath: it.relPath,
        sizeBytes: it.sizeBytes,
        duplicateOf: it.duplicateOf ?? 'another file of this plan',
      })),
    lowConfidence: items
      .filter(
        (it) => it.time === null || it.time.confidence === 'low' || it.time.confidence === 'none',
      )
      .map((it) => it.itemId),
    accounting: plan.accounting.bySource.map((a) => ({
      sourceVolumeKey: a.sourceId ?? 'all',
      cardTotal: a.total,
      toCopy: a.copy + a.conflict,
      alreadyPresent: a.alreadyPresent,
      duplicates: a.duplicate,
      excluded: a.excluded,
      inbox: a.inbox,
      balanced: a.closes,
    })),
    blockers:
      meta.state === 'expired'
        ? [meta.expiredReason ?? 'Plan expired']
        : plan.blockers.map((b) => b.message),
    approvable: plan.approvable && meta.state === 'draft',
    estimatedSeconds: estimate,
  };
}

function targetsOf(refs: {
  itemIds?: string[] | undefined;
  groupIds?: string[] | undefined;
}): PlanEditTarget[] {
  const out: PlanEditTarget[] = [];
  const itemIds = refs.itemIds ?? [];
  if (itemIds.length > 0) out.push({ itemIds });
  for (const g of refs.groupIds ?? []) out.push({ groupId: g });
  return out;
}

/** API edit → planner edits (one per target). */
export function toDomainEdits(e: ApiPlanEdit): PlanEdit[] {
  switch (e.op) {
    case 'move-to-day':
      return targetsOf(e.refs).map((target) => ({ kind: 'move-to-day', target, isoDate: e.day }));
    case 'set-camera-label':
      return [{ kind: 'set-camera-label', cameraKey: e.cameraKey, label: e.label }];
    case 'set-camera-offset':
      return [
        {
          kind: 'set-camera-clock',
          cameraKey: e.cameraKey,
          offsetMinutes: e.offsetMinutes,
          source: 'user',
        },
      ];
    case 'exclude':
      return targetsOf(e.refs).map((target) => ({ kind: 'exclude', target }));
    case 'include':
      return targetsOf(e.refs).map((target) => ({ kind: 'include', target }));
    case 'assign-inbox': {
      const t = e.target;
      const to =
        t.kind === 'day'
          ? ({ kind: 'day', isoDate: t.day } as const)
          : t.kind === 'unsorted'
            ? ({ kind: 'unsorted' } as const)
            : ({ kind: 'other-project', projectId: t.projectId as ProjectId } as const);
      return targetsOf(e.refs).map((target) => ({ kind: 'inbox-assign', target, to }));
    }
  }
}
