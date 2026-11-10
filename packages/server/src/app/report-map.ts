import type {
  ApiSessionReport,
  CardId,
  DriveId,
  ExcludeReason,
  FsType,
  IsoUtc,
  ProjectId,
  ReportInput,
  ReportSummary,
  SessionId,
  SessionReport,
} from '@dit/shared';
import { FS_TYPES } from '@dit/shared';

/** What the app keeps per session in its data folder (the report input is re-rendered when it changes). */
export interface StoredReport {
  schema: 1;
  sessionId: string;
  projectId: string;
  /** Project folders that received the report files (`_DIT/Reports`). */
  projectRoots: { driveId: string; root: string }[];
  /** Per-source accounting rows and card ids (the domain report only has the total). */
  sourceRows: {
    sourceId: string;
    cardId: string | null;
    label: string;
    cardTotal: number;
    copied: number;
    alreadyPresent: number;
    duplicates: number;
    excluded: number;
    failed: number;
    unreadable: number;
  }[];
  excludedByReason: Record<string, number>;
  input: ReportInput;
  claudeNarrative: string | null;
}

const asFs = (s: string): FsType =>
  (FS_TYPES as readonly string[]).includes(s) ? (s as FsType) : 'other';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function outcome(r: SessionReport): ReportSummary['outcome'] {
  if (!r.accounting.closes) return 'unbalanced';
  if (r.status === 'red')
    return r.summary.failed.count + r.summary.unreadable.count > 0 ? 'errors' : 'incomplete';
  return r.status === 'yellow' ? 'warnings' : 'ok';
}

export function toSummary(stored: StoredReport, r: SessionReport): ReportSummary {
  return {
    sessionId: stored.sessionId as SessionId,
    projectId: stored.projectId as ProjectId,
    projectName: r.session.projectName,
    startedAt: r.session.startedAtUtc as IsoUtc,
    endedAt: r.session.finishedAtUtc as IsoUtc,
    outcome: outcome(r),
    cards: r.sources.map((s) => s.cardLabel),
    drives: r.destinations.map((d) => d.drive),
    files: r.summary.copied.count + r.summary.alreadyPresent.count,
    bytes: r.summary.copied.bytes + r.summary.alreadyPresent.bytes,
  };
}

export function toApiReport(stored: StoredReport, r: SessionReport): ApiSessionReport {
  const base = `/api/reports/${stored.sessionId}/files`;
  return {
    ...toSummary(stored, r),
    sources: r.sources.map((s) => {
      const row = stored.sourceRows.find((x) => x.sourceId === s.id);
      const cardId = row?.cardId ?? null;
      return {
        cardId: cardId !== null && UUID.test(cardId) ? (cardId as CardId) : null,
        label: s.cardLabel,
        serial: s.serial === '' ? null : s.serial,
        capacityBytes: s.capacityBytes,
        generation: cardId === null ? null : s.generation,
        readerName: s.reader === '' ? null : s.reader,
      };
    }),
    destinations: r.destinations.map((d) => ({
      driveId: d.id as DriveId,
      name: d.drive,
      fsType: asFs(d.fileSystem),
      freeBeforeBytes: d.freeBeforeBytes,
      freeAfterBytes: d.freeAfterBytes,
      avgBytesPerSec:
        r.timings.perDrive.find((p) => p.destinationId === d.id)?.avgBytesPerSecond ?? 0,
    })),
    summary: {
      copiedFiles: r.summary.copied.count,
      copiedBytes: r.summary.copied.bytes,
      alreadyPresent: r.summary.alreadyPresent.count,
      duplicates: r.summary.duplicates.count,
      excluded: Object.entries(stored.excludedByReason)
        .filter(([, n]) => n > 0)
        .map(([reason, files]) => ({
          reason: ([
            'junk',
            'system',
            'proxy',
            'thumbnail',
            'user-excluded',
            'os-metadata',
          ].includes(reason)
            ? reason
            : 'user-excluded') as ExcludeReason,
          files,
        })),
      errors: r.summary.failed.count + r.summary.unreadable.count,
      retries: r.summary.retries,
    },
    accounting: stored.sourceRows.map((s) => ({
      cardLabel: s.label,
      cardTotal: s.cardTotal,
      copied: s.copied,
      alreadyPresent: s.alreadyPresent,
      duplicates: s.duplicates,
      excluded: s.excluded,
      failed: s.failed,
      unreadable: s.unreadable,
      balanced:
        s.cardTotal ===
        s.copied + s.alreadyPresent + s.duplicates + s.excluded + s.failed + s.unreadable,
    })),
    timeCorrections: r.timeCorrections.map((t) => ({
      camera: t.camera,
      offsetMinutes: Math.round(t.offsetSeconds / 60),
      source: t.source,
    })),
    integrity: {
      algorithm: 'xxh128',
      alsoMd5: false,
      mhlManifests: r.integrity.mhlFiles,
      levels: r.integrity.verifications.map((v) => ({
        name: v.level,
        result: v.result,
        detail: `${String(v.filesChecked)} checked, ${String(v.filesFailed)} failed${v.note === undefined ? '' : ` — ${v.note}`}`,
      })),
    },
    narrative: stored.claudeNarrative ?? r.narrative.map((p) => p.text).join('\n\n'),
    files: { html: `${base}/html`, pdf: `${base}/pdf`, json: `${base}/json` },
  };
}
