import { randomUUID } from 'node:crypto';
import type { IsoUtc, PlanEdit, PlanId, SessionId } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { CAMERA_LABEL_RE } from '../metadata/index.js';
import { BUILTIN_TEMPLATES, parseIsoDate } from '../naming/index.js';
import { calibrateFromGps, cameraKeyFor, validateZones } from '../time/index.js';
import { analyzeDestination } from './analyze-destinations.js';
import { analyzeSource, itemIdOf, readCaptures } from './analyze-sources.js';
import { layoutPlan } from './layout.js';
import { matchItems } from './matching.js';
import type { BasisItem, BuildPlanInput, PlanBasis, PlannerDeps, PlannerPlan } from './types.js';

/**
 * Dry-run plan (spec "Planificare, previzualizare și aprobare"): read-only analysis of the sources and the
 * destinations (scan, metadata, matching, preflight incl. the `_DIT` write test), then the pure layout.
 */
export async function buildPlan(input: BuildPlanInput, deps: PlannerDeps): Promise<PlannerPlan> {
  validateZones(input.project.zones);
  parseIsoDate(input.project.startDate);
  const ids = new Set<string>();
  for (const s of input.sources) {
    if (ids.has(s.sourceId))
      throw new DitError('INVALID_INPUT', 'Duplicate source id', { sourceId: s.sourceId });
    ids.add(s.sourceId);
  }
  const platform = deps.platform ?? process.platform;
  const template = input.template ?? BUILTIN_TEMPLATES[input.project.template];
  const strict = input.strict ?? false;

  const sources = [];
  for (const s of input.sources) sources.push(await analyzeSource(s));
  const captures = await readCaptures(sources, deps.metadata);

  const items: Record<string, BasisItem> = {};
  for (const s of sources) {
    for (const e of s.entries) {
      const itemId = itemIdOf(s.input.sourceId, e.relPath);
      const c = captures.get(itemId);
      items[itemId] = {
        itemId,
        capture: c?.capture ?? null,
        metadataError: c?.error ?? null,
        partialHash: null,
        hash: null,
        readError: null,
        presence: [],
        destinationNotes: [],
      };
    }
  }

  const destinations = [];
  for (const d of input.destinations) {
    destinations.push(
      await analyzeDestination(d, {
        project: input.project,
        template,
        sourceRoots: input.sources.map((s) => s.root),
        writeTest: input.writeTest ?? true,
        deps,
        platform,
      }),
    );
  }

  const identical = await matchItems(
    sources,
    destinations,
    items,
    (id) => {
      const c = items[id]?.capture ?? null;
      return {
        serial: c?.bodySerial ?? null,
        originalTime:
          c === null
            ? null
            : (c.dateTimeOriginal ??
              c.keysCreationDate ??
              c.quickTimeCreateDate ??
              c.xmlCreationDate),
      };
    },
    deps,
    strict,
  );

  const gps = calibrateFromGps(
    Object.values(items).flatMap((b) =>
      b.capture?.gpsDateTime == null || b.capture.dateTimeOriginal === null
        ? []
        : [
            {
              cameraKey: cameraKeyFor(b.capture),
              dateTimeOriginal: b.capture.dateTimeOriginal,
              gpsDateTime: b.capture.gpsDateTime,
            },
          ],
    ),
  );

  const basis: PlanBasis = {
    schema: 1,
    createdAtUtc: deps.clock.nowUtcIso() as IsoUtc,
    platform,
    template,
    project: input.project,
    cameraNames: deps.cameraNames,
    mode: input.mode ?? 'auto',
    strict,
    sessionId: input.sessionId ?? (randomUUID() as SessionId),
    speeds: input.speeds ?? {},
    sources,
    items,
    destinations,
    identical,
    gps,
  };
  return layoutPlan(basis, [], { planId: randomUUID() as PlanId, revision: 0 });
}

function checkEdit(plan: PlannerPlan, e: PlanEdit): void {
  const itemIds = new Set(plan.items.map((i) => i.itemId));
  const groupIds = new Set(plan.items.flatMap((i) => (i.groupId === null ? [] : [i.groupId])));
  const bad = (message: string): never => {
    throw new DitError('INVALID_INPUT', message, { edit: e });
  };
  if ('target' in e) {
    if ('groupId' in e.target) {
      if (!groupIds.has(e.target.groupId)) bad(`Unknown group ${e.target.groupId}`);
    } else if (e.target.itemIds.length === 0 || e.target.itemIds.some((id) => !itemIds.has(id))) {
      bad('Unknown item in edit target');
    }
  }
  if (e.kind === 'move-to-day') parseIsoDate(e.isoDate);
  if (e.kind === 'inbox-assign') {
    if (e.to.kind === 'day') parseIsoDate(e.to.isoDate);
    if (e.to.kind === 'accept-proposal') {
      const ids = 'groupId' in e.target ? null : new Set(e.target.itemIds);
      const hit = plan.items.filter((i) =>
        ids === null ? i.groupId === (e.target as { groupId: string }).groupId : ids.has(i.itemId),
      );
      if (hit.some((i) => i.inbox?.reason !== 'pre-start'))
        bad('Only pre-start files have a proposal');
    }
  }
  if (e.kind === 'set-camera-label' && !CAMERA_LABEL_RE.test(e.label))
    bad(`Invalid camera label ${e.label}`);
  if (
    e.kind === 'set-camera-clock' &&
    (!Number.isInteger(e.offsetMinutes) || Math.abs(e.offsetMinutes) > 24 * 60)
  )
    bad('Camera clock offset must be whole minutes within ±24 h');
}

/** Applies user edits (validated) and recomputes the plan; a new revision with a new hash. Pure. */
export function applyEdits(plan: PlannerPlan, edits: readonly PlanEdit[]): PlannerPlan {
  if (plan.approval !== null) {
    throw new DitError('INVALID_INPUT', 'An approved plan is frozen', { planId: plan.planId });
  }
  for (const e of edits) checkEdit(plan, e);
  return layoutPlan(plan.basis, [...plan.edits, ...edits], {
    planId: plan.planId,
    revision: plan.revision + 1,
  });
}
