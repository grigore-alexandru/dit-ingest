import { randomUUID } from 'node:crypto';
import nodePath from 'node:path';
import type {
  DriveId,
  FileHash,
  HealthCheckProgress,
  HealthCheckResult,
  IsoUtc,
  RepairItem,
  RepairProposal,
  VerifyIssue,
} from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { DriveRegistry } from '../registry/index.js';
import { contentHash } from '../sync/approval.js';
import { hashFileUncached, VERIFY_BUFFER_BYTES } from './hash-file.js';
import { finish } from './manifest.js';
import { findVerifiedByHash, listVerifiedCopies, readMeta, writeMeta } from './registry-view.js';

export const HEALTH_REMINDER_DAYS = 90;
const DAY_MS = 86_400_000;

export interface HealthCheckInput {
  driveRoot: string;
  driveId: DriveId;
  registry: DriveRegistry;
  clock: Clock;
  /** 90–180 (config `health.reminderDays`). */
  reminderDays?: number;
  nativeOs?: NativeOs;
  onProgress?: (p: HealthCheckProgress) => void;
  /** Max progress updates per second (default 10). */
  progressHz?: number;
}

/**
 * Health check (bit-rot scrub): re-reads every Verified copy recorded on the drive without the cache,
 * compares with the stored hash, records the run in the registry and returns the next reminder date.
 */
export async function healthCheckScrub(input: HealthCheckInput): Promise<HealthCheckResult> {
  const days = input.reminderDays ?? HEALTH_REMINDER_DAYS;
  if (!Number.isInteger(days) || days < 90 || days > 180) {
    throw new DitError('INVALID_INPUT', 'reminderDays must be 90–180', { reminderDays: days });
  }
  const { clock } = input;
  const started = clock.nowUtcIso() as IsoUtc;
  const copies = listVerifiedCopies(input.registry, input.driveId);
  const bytesTotal = copies.reduce((s, c) => s + c.sizeBytes, 0);
  const minGap = 1000 / (input.progressHz ?? 10);
  let lastEmit = -Infinity;
  const issues: VerifyIssue[] = [];
  const cachedReads: string[] = [];
  const buffer = new Uint8Array(VERIFY_BUFFER_BYTES);
  let filesDone = 0;
  let filesOk = 0;
  let bytesDone = 0;
  const emit = (current: string | null, force = false): void => {
    if (!input.onProgress) return;
    const now = clock.monotonicMs();
    if (!force && now - lastEmit < minGap) return;
    lastEmit = now;
    input.onProgress({
      filesDone,
      filesTotal: copies.length,
      bytesDone,
      bytesTotal,
      currentRelPath: current,
    });
  };
  for (const c of copies) {
    emit(c.relPath);
    try {
      const h = await hashFileUncached(nodePath.join(input.driveRoot, c.relPath), {
        buffer,
        ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
        onBytes: (n) => {
          bytesDone += n;
          emit(c.relPath);
        },
      });
      if (!h.cacheBypassed) cachedReads.push(c.relPath);
      if (h.hash === c.hash) filesOk++;
      else
        issues.push({
          kind: 'mismatch',
          relPath: c.relPath,
          expected: c.hash,
          actual: h.hash,
          detail: null,
        });
    } catch (e) {
      if (!isDitError(e)) throw e;
      issues.push({
        kind: e.code === 'NOT_FOUND' ? 'missing' : 'unreadable',
        relPath: c.relPath,
        expected: c.hash,
        actual: null,
        detail: e.message,
      });
    }
    filesDone++;
  }
  emit(null, true);
  const nextReminderDate = new Date(clock.nowMs() + days * DAY_MS).toISOString().slice(0, 10);
  writeMeta(input.registry, 'health:last_scrub_utc', clock.nowUtcIso());
  writeMeta(input.registry, 'health:next_reminder_date', nextReminderDate);
  return {
    ...finish('scrub', input.driveId, started, clock, {
      filesExpected: copies.length,
      filesChecked: filesDone,
      filesOk,
      bytesChecked: bytesDone,
      issues,
      cachedReads,
    }),
    nextReminderDate,
  };
}

/** Last scrub and whether the health-check reminder is due (never scrubbed = due). */
export function healthReminder(
  registry: DriveRegistry,
  clock: Clock,
): { lastScrubUtc: string | null; nextReminderDate: string | null; due: boolean } {
  const lastScrubUtc = readMeta(registry, 'health:last_scrub_utc');
  const nextReminderDate = readMeta(registry, 'health:next_reminder_date');
  const today = clock.nowUtcIso().slice(0, 10);
  return {
    lastScrubUtc,
    nextReminderDate,
    due: nextReminderDate === null || today >= nextReminderDate,
  };
}

export interface RepairFinding {
  driveId: DriveId;
  /** Relative to the drive root. */
  relPath: string;
  expected: FileHash;
  actual: FileHash | null;
  sizeBytes: number;
}

/** Scrub mismatch/missing issues as repair findings. */
export function findingsFromScrub(
  result: HealthCheckResult,
  registry: DriveRegistry,
): RepairFinding[] {
  if (result.driveId === null) return [];
  const sizes = new Map(
    listVerifiedCopies(registry, result.driveId).map((c) => [c.relPath, c.sizeBytes]),
  );
  const driveId = result.driveId;
  return result.issues.flatMap((i) =>
    (i.kind === 'mismatch' || i.kind === 'missing') && i.expected !== null
      ? [
          {
            driveId,
            relPath: i.relPath,
            expected: i.expected,
            actual: i.actual,
            sizeBytes: sizes.get(i.relPath) ?? 0,
          },
        ]
      : [],
  );
}

export interface RepairDrive {
  driveId: DriveId;
  /** null = not connected. */
  driveRoot: string | null;
  registry: DriveRegistry | null;
}

/**
 * Auto-repair PROPOSALS: for each corrupt/missing copy, finds a copy of the same hash on another connected
 * drive, re-hashes it (uncached) to confirm it is intact and proposes replacing the bad copy. Executes nothing.
 */
export async function proposeRepairs(input: {
  findings: RepairFinding[];
  drives: RepairDrive[];
  clock: Clock;
  nativeOs?: NativeOs;
}): Promise<RepairProposal> {
  const items: RepairItem[] = [];
  const unrepairable: RepairProposal['unrepairable'] = [];
  const buffer = new Uint8Array(VERIFY_BUFFER_BYTES);
  let n = 0;
  for (const f of input.findings) {
    let good: RepairItem['good'] | null = null;
    for (const d of input.drives) {
      if (d.driveId === f.driveId || d.driveRoot === null || d.registry === null || good) continue;
      for (const c of findVerifiedByHash(d.registry, d.driveId, f.expected)) {
        try {
          const h = await hashFileUncached(nodePath.join(d.driveRoot, c.relPath), {
            buffer,
            ...(input.nativeOs ? { nativeOs: input.nativeOs } : {}),
          });
          if (h.hash === f.expected) {
            good = { driveId: d.driveId, relPath: c.relPath };
            break;
          }
        } catch (e) {
          if (!isDitError(e)) throw e;
        }
      }
    }
    if (good === null) {
      unrepairable.push({ driveId: f.driveId, relPath: f.relPath, hash: f.expected });
      continue;
    }
    n++;
    items.push({
      itemId: `repair-${String(n).padStart(4, '0')}`,
      hash: f.expected,
      sizeBytes: f.sizeBytes,
      bad: { driveId: f.driveId, relPath: f.relPath, actualHash: f.actual },
      good,
    });
  }
  const proposalId = randomUUID();
  return {
    proposalId,
    createdAtUtc: input.clock.nowUtcIso() as IsoUtc,
    items,
    unrepairable,
    proposalHash: contentHash(proposalId, items),
  };
}
