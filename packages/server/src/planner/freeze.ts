import type {
  DriveId,
  FileRecordInput,
  FrozenPlan,
  IsoUtc,
  Plan,
  PlanExpiryReason,
  PlanRevalidation,
  SourceFacts,
} from '@dit/shared';
import { systemClock, type Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';
import type { DriveRegistry } from '../registry/index.js';
import { hashPlan } from './plan-hash.js';
import type { CopyPlanInput, DestinationInfo } from './types.js';

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/**
 * Approval = frozen plan (G10). The caller passes the hash the user saw; it must equal the plan's hash and the
 * plan must still hash to it (nothing changed since). Returns a deep-frozen copy without the analysis basis.
 */
export function approvePlan(plan: Plan, planHash: string, clock: Clock = systemClock): FrozenPlan {
  if (plan.approval !== null) {
    throw new DitError('INVALID_INPUT', 'Plan is already approved', { planId: plan.planId });
  }
  const actual = hashPlan(plan);
  if (planHash !== plan.planHash || actual !== plan.planHash) {
    throw new DitError('PLAN_HASH_MISMATCH', 'The plan changed since it was shown', {
      planId: plan.planId,
      expected: planHash,
      actual,
    });
  }
  if (!plan.approvable) {
    throw new DitError('PLAN_NOT_APPROVABLE', 'The plan has blocking issues', {
      planId: plan.planId,
      blockers: plan.blockers.map((b) => b.code),
    });
  }
  const copy: Record<string, unknown> = { ...plan };
  delete copy.basis;
  const frozen = {
    ...(structuredClone(copy) as unknown as Plan),
    approval: { approvedAtUtc: clock.nowUtcIso() as IsoUtc, planHash: plan.planHash },
  };
  return deepFreeze(frozen);
}

/**
 * Before start: card listing, destination set and space must still match the frozen plan; otherwise the plan
 * expires and is recomputed (spec "Aprobare = plan înghețat").
 */
export function revalidate(
  frozen: FrozenPlan,
  current: { sources: readonly SourceFacts[]; destinations: readonly DestinationInfo[] },
): PlanRevalidation {
  const reasons: PlanExpiryReason[] = [];
  const add = (
    code: PlanExpiryReason['code'],
    message: string,
    sourceId: string | null,
    destinationId: string | null,
  ): void => {
    reasons.push({ code, message, sourceId, destinationId });
  };
  for (const s of frozen.sources) {
    const now = current.sources.find((x) => x.sourceId === s.sourceId);
    if (now === undefined) add('source-missing', 'Source is no longer connected', s.sourceId, null);
    else if (
      now.listingHash !== s.listingHash ||
      now.fileCount !== s.fileCount ||
      now.totalBytes !== s.totalBytes
    )
      add('source-changed', 'Source content changed since the plan', s.sourceId, null);
  }
  for (const d of frozen.destinations) {
    const now = current.destinations.find((x) => x.destinationId === d.destinationId);
    if (now === undefined) {
      add('destination-missing', 'Destination is no longer connected', null, d.destinationId);
      continue;
    }
    if (now.readOnly)
      add('destination-read-only', 'Destination became read-only', null, d.destinationId);
    if (now.isSourceVolume !== d.isSourceVolume || now.fsType !== d.fsType)
      add('destination-changed', 'Destination volume changed', null, d.destinationId);
    const req = frozen.space.find((x) => x.destinationId === d.destinationId)?.requiredBytes ?? 0;
    if (now.freeBytes < req)
      add(
        'insufficient-space',
        `Free space dropped below the ${String(req)} bytes required`,
        null,
        d.destinationId,
      );
  }
  for (const d of current.destinations) {
    if (!frozen.destinations.some((x) => x.destinationId === d.destinationId))
      add('destination-added', 'A destination not in the plan was added', null, d.destinationId);
  }
  return reasons.length === 0 ? { status: 'ok' } : { status: 'expired', reasons };
}

function assertFrozen(plan: Plan): asserts plan is FrozenPlan {
  if (plan.approval?.planHash !== plan.planHash || hashPlan(plan) !== plan.planHash) {
    throw new DitError('PLAN_NOT_APPROVABLE', 'Only an approved, unchanged plan can be executed', {
      planId: plan.planId,
    });
  }
}

/** Copy-engine input of an approved plan: every item with at least one target to write. */
export function toCopyPlanInput(plan: FrozenPlan): CopyPlanInput {
  assertFrozen(plan);
  const roots = new Map(plan.destinations.map((d) => [d.destinationId, d.root]));
  return {
    planId: plan.planId,
    planHash: plan.planHash,
    sessionId: plan.sessionId,
    mode: plan.mode,
    destinations: plan.destinations.map((d) => ({
      destinationId: d.destinationId,
      root: d.root,
      physicalDiskKey: d.physicalDiskKey,
      deviceKind: d.deviceKind,
    })),
    items: plan.items
      .filter((it) => it.action === 'copy' || it.action === 'conflict')
      .map((it) => ({
        itemId: it.itemId,
        sourceAbsPath: it.sourceAbsPath,
        sourceRelPath: it.relPath,
        sizeBytes: it.sizeBytes,
        mtimeMs: it.mtimeMs,
        targets: it.targets
          .filter((t) => t.state !== 'existing')
          .map((t) => ({
            destinationId: t.destinationId,
            destRoot: roots.get(t.destinationId) ?? '',
            relPath: t.relPath,
          })),
        ...(it.groupId === null ? {} : { groupId: it.groupId }),
      })),
  };
}

/**
 * Registers identical files found on a destination without a registry entry ("registru pierdut": recognized by
 * hash, registered, skipped). Source and destination hashes were computed independently during planning.
 */
export function registerFoundCopies(
  plan: FrozenPlan,
  registryFor: (destinationId: string) => DriveRegistry | null,
): number {
  assertFrozen(plan);
  const sources = new Map(plan.sources.map((s) => [s.sourceId, s]));
  let n = 0;
  for (const it of plan.items) {
    const hash = it.hash;
    if (hash === null) continue;
    for (const t of it.targets) {
      if (!t.registerOnApply) continue;
      const reg = registryFor(t.destinationId);
      const driveId = t.destinationId as DriveId;
      if (reg?.files.findOccupant(driveId, t.relPath) !== null) continue;
      const src = sources.get(it.sourceId);
      const input: FileRecordInput = {
        hash,
        size: it.sizeBytes,
        originalCardPath: it.relPath,
        originalName: it.name,
        cardId: src?.cardId ?? null,
        cardGeneration: src?.generation ?? null,
        cameraSerial: it.cameraSerial,
        originalTime: it.originalTime,
        correctedTimeUtc: it.time?.utc ?? null,
        timeSource: it.time?.source ?? null,
        timeConfidence: it.time?.confidence ?? null,
        projectId: plan.project.projectId,
        sessionId: null,
      };
      reg.withBatch(() => {
        const rec = reg.files.insert(input);
        reg.files.markVerified(rec.fileId, driveId, t.relPath, hash);
      });
      n++;
    }
  }
  return n;
}
