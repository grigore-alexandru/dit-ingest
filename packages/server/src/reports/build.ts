import type {
  FileOutcomeStatus,
  ReportDecisionEvent,
  ReportInput,
  ReportNarrativeParagraph,
  ReportStatus,
  ReportSummaryRow,
  SessionReport,
} from '@dit/shared';

const KIND_LABEL: Record<ReportDecisionEvent['kind'], string> = {
  decision: 'Decision',
  problem: 'Problem',
  repair: 'Repair',
};

/**
 * Deterministic narrative: one paragraph per event, in event order, built only from the
 * event's own fields (subject, decision, reason). Nothing is inferred or invented.
 */
export function buildNarrative(events: readonly ReportDecisionEvent[]): ReportNarrativeParagraph[] {
  return [...events]
    .sort((a, b) => a.atUtc.localeCompare(b.atUtc))
    .map((e) => ({
      kind: e.kind,
      text: `${KIND_LABEL[e.kind]} (${e.atUtc}) – ${e.subject}: ${e.decision}. Reason: ${e.reason}.`,
    }));
}

const EMPTY: ReportSummaryRow = { count: 0, bytes: 0 };

/**
 * Status rules. red: accounting does not close, any failed/unreadable file, or a failed
 * verification level. yellow: retries, problem events, skipped verification, no verification
 * at all. green otherwise.
 */
export function buildReport(input: ReportInput): SessionReport {
  const rows: Record<FileOutcomeStatus, ReportSummaryRow> = {
    copied: { ...EMPTY },
    alreadyPresent: { ...EMPTY },
    duplicate: { ...EMPTY },
    excluded: { ...EMPTY },
    failed: { ...EMPTY },
    unreadable: { ...EMPTY },
  };
  for (const f of input.files) {
    rows[f.status].count += 1;
    rows[f.status].bytes += f.bytes;
  }

  const total = input.sources.reduce((n, s) => n + s.totalFiles, 0);
  const sum = input.files.length;
  const accounting = {
    total,
    copied: rows.copied.count,
    alreadyPresent: rows.alreadyPresent.count,
    duplicates: rows.duplicate.count,
    excluded: rows.excluded.count,
    failed: rows.failed.count,
    unreadable: rows.unreadable.count,
    sum,
    closes: total === sum,
  };

  const reasons: string[] = [];
  let status: ReportStatus = 'green';
  const raise = (to: ReportStatus, why: string): void => {
    reasons.push(why);
    if (to === 'red' || status === 'green') status = to;
  };

  if (!accounting.closes) {
    raise('red', `Card accounting does not close: total ${String(total)} ≠ sum ${String(sum)}.`);
  }
  if (rows.failed.count > 0) raise('red', `${String(rows.failed.count)} files failed.`);
  if (rows.unreadable.count > 0) raise('red', `${String(rows.unreadable.count)} files unreadable.`);
  for (const v of input.integrity.verifications) {
    if (v.result === 'fail')
      raise('red', `Verification "${v.level}" failed (${String(v.filesFailed)} files).`);
  }
  if (input.integrity.verifications.length === 0) raise('yellow', 'No verification recorded.');
  for (const v of input.integrity.verifications) {
    if (v.result === 'skipped') raise('yellow', `Verification "${v.level}" was skipped.`);
  }
  if (input.retries.length > 0) raise('yellow', `${String(input.retries.length)} files retried.`);
  const problems = input.events.filter((e) => e.kind === 'problem').length;
  if (problems > 0) raise('yellow', `${String(problems)} problems recorded in the log.`);

  const drives = new Map(input.destinations.map((d) => [d.id, d.drive]));
  const durationMs = Math.max(
    0,
    Date.parse(input.session.finishedAtUtc) - Date.parse(input.session.startedAtUtc),
  );

  return {
    schemaVersion: 1,
    status,
    statusReasons: reasons,
    session: input.session,
    sources: input.sources,
    destinations: input.destinations.map((d) => ({
      ...d,
      usedBytes: Math.max(0, d.freeBeforeBytes - d.freeAfterBytes),
    })),
    summary: {
      copied: rows.copied,
      alreadyPresent: rows.alreadyPresent,
      duplicates: rows.duplicate,
      excluded: rows.excluded,
      failed: rows.failed,
      unreadable: rows.unreadable,
      retries: input.retries.length,
    },
    exclusions: input.files
      .filter((f) => f.status === 'excluded')
      .map((f) => ({ path: f.path, reason: f.reason ?? '(no reason recorded)' })),
    problemFiles: input.files
      .filter(
        (f): f is typeof f & { status: 'failed' | 'unreadable' } =>
          f.status === 'failed' || f.status === 'unreadable',
      )
      .map((f) => ({ path: f.path, status: f.status, reason: f.reason ?? '(no reason recorded)' })),
    retries: input.retries,
    accounting,
    timeCorrections: input.timeCorrections,
    integrity: input.integrity,
    timings: {
      startedAtUtc: input.session.startedAtUtc,
      finishedAtUtc: input.session.finishedAtUtc,
      durationMs,
      perDrive: input.timings.map((t) => ({
        ...t,
        drive: drives.get(t.destinationId) ?? t.destinationId,
        avgBytesPerSecond: t.durationMs > 0 ? Math.round((t.bytes * 1000) / t.durationMs) : 0,
      })),
    },
    events: input.events,
    narrative: buildNarrative(input.events),
  };
}
