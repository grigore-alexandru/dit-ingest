import type {
  CameraClock,
  Category,
  DayAssignment,
  InboxReason,
  PlanCamera,
  PlanEdit,
  PlanEditTarget,
  PlanExcludeReason,
  PlanId,
  PlanItem,
  PlanItemAction,
  PlanPlacement,
  PlanTarget,
  ProjectId,
  ProjectSettings,
  TimeResult,
} from '@dit/shared';
import { xxh128Hex } from '../hash/index.js';
import { modelLabel, resolveCameraLabel } from '../metadata/index.js';
import {
  buildFileName,
  buildSidecarName,
  foldKey,
  formatDayNumber,
  formatEuDate,
  dayNumber,
  parseIsoDate,
  renderFolderPath,
  resolveCollision,
  sanitizeSegment,
  type FolderTemplate,
} from '../naming/index.js';
import { dirOf } from '../scan/classify.js';
import {
  cameraKeyFor,
  dayFor,
  profileFor,
  resolveCaptureTime,
  type CaptureMeta,
} from '../time/index.js';
import { itemIdOf, minimalCapture } from './analyze-sources.js';
import { buildReport } from './report.js';
import type { PlanBasis, PlannerPlan } from './types.js';
import { hashPlan } from './plan-hash.js';

type Placement = PlanPlacement | { kind: 'accept-proposal' };

interface EditState {
  placement: Map<string, Placement>; // by group key
  excluded: Map<string, boolean>; // by item id: true = user-excluded, false = user-included
  labels: Map<string, string>;
  clocks: Map<string, CameraClock>;
}

interface Row {
  item: PlanItem;
  groupKey: string;
  classifierExclude: PlanExcludeReason | null;
  capture: CaptureMeta | null;
  primaryId: string;
  unitRoot: string | null;
}

/** Group keys an edit target refers to (an item moves with its whole group: groups stay together). */
export function targetGroupKeys(target: PlanEditTarget, groupKeyOf: Map<string, string>): string[] {
  if ('groupId' in target) return [target.groupId];
  return [...new Set(target.itemIds.map((id) => groupKeyOf.get(id) ?? id))];
}

function replay(
  edits: readonly PlanEdit[],
  groupKeyOf: Map<string, string>,
  members: Map<string, string[]>,
): EditState {
  const st: EditState = {
    placement: new Map(),
    excluded: new Map(),
    labels: new Map(),
    clocks: new Map(),
  };
  const itemsOf = (t: PlanEditTarget): string[] =>
    'groupId' in t ? (members.get(t.groupId) ?? []) : t.itemIds;
  for (const e of edits) {
    switch (e.kind) {
      case 'move-to-day':
        for (const g of targetGroupKeys(e.target, groupKeyOf))
          st.placement.set(g, { kind: 'day', isoDate: e.isoDate });
        break;
      case 'inbox-assign':
        for (const g of targetGroupKeys(e.target, groupKeyOf)) st.placement.set(g, e.to);
        break;
      case 'exclude':
        for (const id of itemsOf(e.target)) st.excluded.set(id, true);
        break;
      case 'include':
        for (const id of itemsOf(e.target)) st.excluded.set(id, false);
        break;
      case 'set-camera-label':
        st.labels.set(e.cameraKey, e.label);
        break;
      case 'set-camera-clock':
        st.clocks.set(e.cameraKey, {
          cameraKey: e.cameraKey,
          offsetMinutes: e.offsetMinutes,
          source: e.source,
        });
        break;
    }
  }
  return st;
}

/** A user-chosen day as a DayAssignment (numbering fixed by the project start date, Day 00 before it). */
export function dayFromIso(isoDate: string, project: ProjectSettings): DayAssignment {
  parseIsoDate(isoDate);
  const dayIndex = dayNumber(project.startDate, isoDate);
  const dayDate = formatEuDate(isoDate);
  return {
    dayIndex,
    isoDate,
    dayDate,
    label: `Day ${formatDayNumber(dayIndex)} - ${dayDate}`,
    preStart: isoDate < project.startDate,
    afterEnd: project.endDate !== null && isoDate > project.endDate,
  };
}

function inboxReasonOf(time: TimeResult, day: DayAssignment | null): InboxReason | null {
  if (time.utc === null || day === null) return 'no-date';
  if (time.implausible) return 'implausible-date';
  if (time.notes.some((n) => n.code === 'ambiguous-video-day')) return 'ambiguous-day';
  if (day.preStart) return 'pre-start';
  if (day.afterEnd) return 'after-end';
  return null;
}

function rawTimeOf(c: CaptureMeta | null): string | null {
  if (c === null) return null;
  return c.dateTimeOriginal ?? c.keysCreationDate ?? c.quickTimeCreateDate ?? c.xmlCreationDate;
}

/** Day-level segment index of a template (the level that holds `{NN}` or `{DD.MM.YYYY}`). */
function dayLevelIndex(template: FolderTemplate): number {
  let node: FolderTemplate['root'] | undefined = template.root;
  let i = 0;
  let found = -1;
  while (node !== undefined) {
    if (node.segment.includes('{NN}') || node.segment.includes('{DD.MM.YYYY}')) found = i;
    node = node.children[0];
    i++;
  }
  return found;
}

/**
 * Pure layout: the whole plan from the analysis basis plus the user's edits (replayed in order). Every edit
 * produces a new plan revision with a new hash.
 */
export function layoutPlan(
  basis: PlanBasis,
  edits: readonly PlanEdit[],
  ids: { planId: PlanId; revision: number },
): PlannerPlan {
  // ---- items and groups ------------------------------------------------------------------------------
  const rows: Row[] = [];
  const groupKeyOf = new Map<string, string>();
  const members = new Map<string, string[]>();
  for (const s of basis.sources) {
    const sid = s.input.sourceId;
    const groupOf = new Map<
      string,
      { key: string; kind: PlanItem['groupKind']; primary: string; unitRoot: string | null }
    >();
    for (const g of s.groups) {
      const key = itemIdOf(sid, g.groupId);
      members.set(
        key,
        g.members.map((m) => itemIdOf(sid, m)),
      );
      for (const m of g.members)
        groupOf.set(m, { key, kind: g.kind, primary: g.primary, unitRoot: g.unitRoot });
    }
    s.entries.forEach((e, i) => {
      const c = s.classifications[i];
      if (c === undefined) return;
      const itemId = itemIdOf(sid, e.relPath);
      const g = groupOf.get(e.relPath);
      const groupKey = g?.key ?? itemId;
      groupKeyOf.set(itemId, groupKey);
      const b = basis.items[itemId];
      rows.push({
        groupKey,
        classifierExclude: c.excludeReason ?? null,
        capture: b?.capture ?? null,
        primaryId: g === undefined ? itemId : itemIdOf(sid, g.primary),
        unitRoot: g?.unitRoot ?? null,
        item: {
          itemId,
          sourceId: sid,
          relPath: e.relPath,
          sourceAbsPath: e.absPath,
          name: e.name,
          sizeBytes: e.sizeBytes,
          mtimeMs: e.mtimeMs,
          category: c.category,
          role: c.role,
          flags: c.flags,
          groupId: g?.key ?? null,
          groupKind: g?.kind ?? null,
          groupPrimary: g?.primary === e.relPath,
          action: 'copy',
          reason: null,
          excludeReason: null,
          duplicateOf: null,
          cameraKey: 'UNKNOWN||',
          cameraLabel: 'Unknown',
          cameraSerial: null,
          originalTime: null,
          time: null,
          day: null,
          placement: null,
          inbox: null,
          targetName: null,
          targetRelPath: null,
          targets: [],
          thumbnailId: null,
          hash: b?.hash ?? null,
          notes: [
            ...(b?.readError == null ? [] : [`read error: ${b.readError}`]),
            ...(b?.metadataError == null ? [] : [`metadata: ${b.metadataError}`]),
          ],
        },
      });
    });
  }
  const byId = new Map(rows.map((r) => [r.item.itemId, r]));
  const st = replay(edits, groupKeyOf, members);

  // ---- project clocks (user edits win), cameras and labels -------------------------------------------
  const clocks = new Map<string, CameraClock>();
  for (const g of basis.gps) {
    if (g.consistent && g.sampleCount > 0)
      clocks.set(g.cameraKey, {
        cameraKey: g.cameraKey,
        offsetMinutes: g.offsetMinutes,
        source: 'gps-calibration',
      });
  }
  for (const c of basis.project.cameraClocks) clocks.set(c.cameraKey, c);
  for (const c of st.clocks.values()) clocks.set(c.cameraKey, c);
  const project: ProjectSettings = {
    ...basis.project,
    cameraClocks: [
      ...basis.project.cameraClocks.filter((c) => !st.clocks.has(c.cameraKey)),
      ...st.clocks.values(),
    ],
  };

  let table = basis.cameraNames;
  const cameras = new Map<string, PlanCamera>();
  let renamed = 0;
  for (const r of rows) {
    if (r.capture === null || r.primaryId !== r.item.itemId) continue;
    const id = { make: r.capture.make, model: r.capture.model, bodySerial: r.capture.bodySerial };
    const key = cameraKeyFor(id);
    const cam = cameras.get(key);
    if (cam !== undefined) {
      cam.itemCount++;
      continue;
    }
    const known = table.bodies[key] !== undefined;
    const res = resolveCameraLabel(table, id);
    table = res.table;
    renamed += res.renamed.length;
    cameras.set(key, {
      cameraKey: key,
      make: id.make,
      model: id.model,
      serial: id.bodySerial,
      label: res.label ?? 'Unknown',
      labelSource: res.label === null ? 'fallback' : known || !res.changed ? 'table' : 'auto',
      clock: clocks.get(key) ?? null,
      gps: basis.gps.find((g) => g.cameraKey === key) ?? null,
      itemCount: 1,
    });
  }
  for (const cam of cameras.values()) {
    if (cam.labelSource === 'fallback') continue;
    cam.label = table.bodies[cam.cameraKey]?.label ?? modelLabel(table, cam) ?? cam.label;
    const user = st.labels.get(cam.cameraKey);
    if (user !== undefined) {
      cam.label = user;
      cam.labelSource = 'user';
    }
  }

  // ---- time, day and placement per group ---------------------------------------------------------------
  interface GroupInfo {
    time: TimeResult;
    day: DayAssignment | null;
    placement: PlanItem['placement'];
    inbox: PlanItem['inbox'];
    otherProject: ProjectId | null;
    cameraKey: string;
    capture: CaptureMeta;
  }
  const groups = new Map<string, GroupInfo>();
  const groupInfo = (r: Row): GroupInfo => {
    const cached = groups.get(r.groupKey);
    if (cached !== undefined) return cached;
    const primary = byId.get(r.primaryId) ?? r;
    const capture =
      primary.capture ??
      minimalCapture(
        { ...primary.item, ext: '', birthtimeMs: 0, absPath: primary.item.sourceAbsPath },
        primary.item.category === 'video',
      );
    const cameraKey = cameraKeyFor(capture);
    const time = resolveCaptureTime(
      capture,
      profileFor(capture),
      clocks.get(cameraKey) ?? null,
      project,
    );
    const auto = time.utc === null ? null : dayFor(time.utc, project);
    const reason = inboxReasonOf(time, auto);
    const p = st.placement.get(r.groupKey);
    let info: GroupInfo = {
      time,
      day: auto,
      placement: 'auto',
      inbox: null,
      otherProject: null,
      cameraKey,
      capture,
    };
    if (reason !== null)
      info.inbox = { reason, proposedDay: reason === 'pre-start' ? auto : null, resolved: false };
    const resolve = (): void => {
      if (info.inbox !== null) info.inbox = { ...info.inbox, resolved: true };
    };
    if (p?.kind === 'day') {
      info = { ...info, day: dayFromIso(p.isoDate, project), placement: 'user-day' };
      resolve();
    } else if (p?.kind === 'unsorted') {
      info = { ...info, day: null, placement: 'unsorted' };
      resolve();
    } else if (p?.kind === 'other-project') {
      info = { ...info, day: null, placement: 'other-project', otherProject: p.projectId };
      resolve();
    } else if (p?.kind === 'accept-proposal' && reason === 'pre-start') {
      info = { ...info, placement: 'proposal' };
      resolve();
    } else if (reason !== null) {
      info = { ...info, day: reason === 'pre-start' ? auto : null, placement: null };
    }
    groups.set(r.groupKey, info);
    return info;
  };

  // ---- exclusion, inbox, duplicates -----------------------------------------------------------------
  const isOut = (r: Row): PlanExcludeReason | null => {
    const user = st.excluded.get(r.item.itemId);
    if (user === true) return 'user-excluded';
    if (r.classifierExclude !== null && user !== false) return r.classifierExclude;
    if (groupInfo(r).otherProject !== null) return 'other-project';
    return null;
  };
  for (const r of rows) {
    const g = groupInfo(r);
    const cam = cameras.get(g.cameraKey);
    Object.assign(r.item, {
      cameraKey: g.cameraKey,
      cameraLabel: cam?.label ?? 'Unknown',
      cameraSerial: g.capture.bodySerial,
      originalTime: rawTimeOf(r.capture ?? g.capture),
      time: g.time,
      day: g.day,
      placement: g.placement,
      inbox: g.inbox,
    });
    const out = isOut(r);
    if (out !== null) {
      r.item.action = 'excluded';
      r.item.excludeReason = out;
      r.item.reason = out;
    } else if (g.inbox !== null && !g.inbox.resolved) {
      r.item.action = 'inbox';
      r.item.reason = g.inbox.reason;
    }
    if ((r.item.category === 'photo' || r.item.category === 'video') && r.item.groupPrimary)
      r.item.thumbnailId = xxh128Hex(Buffer.from(`${r.item.sourceId}\0${r.item.relPath}`, 'utf8'));
  }
  for (const set of basis.identical) {
    const kept = set.filter((id) => byId.get(id)?.item.action !== 'excluded');
    const canonical = kept[0];
    for (const id of kept.slice(1)) {
      const r = byId.get(id);
      if (r === undefined || canonical === undefined) continue;
      r.item.action = 'duplicate';
      r.item.duplicateOf = canonical;
      r.item.reason = 'dual-slot-duplicate';
    }
  }

  // ---- folders, names and per-destination targets ---------------------------------------------------
  const placed = rows.filter((r) => r.item.action !== 'excluded');
  const categoriesPresent = new Set<Category>(
    placed.map((r) => (byId.get(r.primaryId) ?? r).item.category),
  );
  for (const d of basis.destinations)
    for (const c of d.existingCategories) categoriesPresent.add(c as Category);
  const dayLevel = dayLevelIndex(basis.template);
  const taken = new Map(
    basis.destinations.map((d) => [d.info.destinationId, new Set(d.takenKeys)]),
  );
  const prefixes = new Map<string, string | null>();
  for (const r of rows) {
    const it = r.item;
    if (it.action === 'excluded' || it.action === 'duplicate' || it.action === 'inbox') continue;
    const primary = byId.get(r.primaryId) ?? r;
    const category = primary.item.category;
    const day = it.day;
    const rendered = renderFolderPath(
      basis.template,
      { settings: project, categoriesPresent },
      { category, dayDate: day?.isoDate ?? project.startDate },
    );
    const segs = rendered.segments.slice(1);
    if (day === null) {
      // Unsorted: replaces the day level (or sits at the deepest level of a template without one).
      const at = dayLevel - 1;
      if (at >= 0 && at < segs.length) segs[at] = 'Unsorted';
      else segs.push('Unsorted');
    }
    it.notes.push(...rendered.notes);
    let fileName: string;
    let innerDir = segs.join('/');
    if (r.unitRoot !== null) {
      // Structured clip (RED .RDC, P2 CONTENTS): the unit folder is copied as it is, nothing renamed.
      const parent = dirOf(r.unitRoot);
      const sub = (parent === '' ? it.relPath : it.relPath.slice(parent.length + 1)).split('/');
      fileName = sanitizeSegment(sub.pop() ?? it.name).value;
      innerDir = [innerDir, ...sub.map((x) => sanitizeSegment(x).value)]
        .filter((x) => x !== '')
        .join('/');
    } else if (r.primaryId === it.itemId) {
      const usable = it.time?.local != null && !it.time.implausible;
      const res = buildFileName({
        originalName: it.name,
        captureLocal: usable ? (it.time?.local ?? '').slice(0, 23) : '',
        camera: it.cameraLabel,
        rename: project.renameFiles && usable,
      });
      prefixes.set(r.groupKey, res.prefix);
      fileName = res.name;
      it.notes.push(...res.notes);
    } else {
      if (!prefixes.has(r.groupKey)) {
        const p = byId.get(r.primaryId);
        const usable = p?.item.time?.local != null && !p.item.time.implausible;
        prefixes.set(
          r.groupKey,
          usable && project.renameFiles
            ? buildFileName({
                originalName: p.item.name,
                captureLocal: (p.item.time?.local ?? '').slice(0, 23),
                camera: p.item.cameraLabel,
                rename: true,
              }).prefix
            : null,
        );
      }
      const res = buildSidecarName(prefixes.get(r.groupKey) ?? null, it.name);
      fileName = res.name;
      it.notes.push(...res.notes);
    }
    it.targetName = fileName;
    it.targetRelPath = innerDir === '' ? fileName : `${innerDir}/${fileName}`;

    const targets: PlanTarget[] = [];
    for (const d of basis.destinations) {
      const did = d.info.destinationId;
      const pres = basis.items[it.itemId]?.presence.find((p) => p.destinationId === did);
      if (pres !== undefined) {
        targets.push({
          destinationId: did,
          relPath: pres.relPath,
          state: 'existing',
          presentVia: pres.via,
          conflictWith: null,
          registerOnApply: !pres.registered,
        });
        continue;
      }
      const set = taken.get(did) ?? new Set<string>();
      const dir = innerDir === '' ? d.projectFolder : `${d.projectFolder}/${innerDir}`;
      const res = resolveCollision(fileName, (n) => set.has(foldKey(`${dir}/${n}`)));
      const relPath = `${dir}/${res.name}`;
      set.add(foldKey(relPath));
      targets.push({
        destinationId: did,
        relPath,
        state: res.suffix > 0 ? 'conflict' : 'new',
        presentVia: null,
        conflictWith: res.suffix > 0 ? `${dir}/${fileName}` : null,
        registerOnApply: false,
      });
    }
    it.targets = targets;
    let action: PlanItemAction = 'copy';
    if (targets.some((t) => t.state === 'conflict')) {
      action = 'conflict';
      it.reason = 'name-collision';
    } else if (targets.length > 0 && targets.every((t) => t.state === 'existing')) {
      action = 'already-present';
      it.reason = targets.some((t) => t.presentVia === 'registry')
        ? 'registry-match'
        : 'content-match';
    }
    it.action = action;
  }

  const items = rows.map((r) => r.item);
  const report = buildReport(basis, project, items, [...cameras.values()], renamed);
  const plan: PlannerPlan = {
    schema: 1,
    planId: ids.planId,
    revision: ids.revision,
    planHash: '' as PlannerPlan['planHash'],
    createdAtUtc: basis.createdAtUtc,
    sessionId: basis.sessionId,
    mode: basis.mode,
    strict: basis.strict,
    project,
    items,
    edits: [...edits],
    approval: null,
    ...report,
    basis,
  };
  plan.planHash = hashPlan(plan);
  return plan;
}
