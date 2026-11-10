import fs from 'node:fs';
import nodePath from 'node:path';
import type {
  ApiSessionReport,
  HistoryResponse,
  ReportSummary,
  ReportVerification,
  SessionReport,
} from '@dit/shared';
import { DitError } from '../errors/index.js';
import { buildReport, renderHtml, renderJson, renderPdf, writeReport } from '../reports/index.js';
import type { App } from './app.js';
import { toApiReport, toSummary, type StoredReport } from './report-map.js';

export type ReportContext = Omit<StoredReport, 'schema'>;

const dirOf = (app: App): string => nodePath.join(app.paths.dataDir, 'reports');
const fileOf = (app: App, sessionId: string): string => {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId))
    throw new DitError('INVALID_INPUT', 'Invalid session id', { sessionId });
  return nodePath.join(dirOf(app), `${sessionId}.json`);
};

function render(stored: StoredReport): SessionReport {
  const r = buildReport(stored.input);
  return stored.claudeNarrative === null ? r : { ...r, claudeNarrative: stored.claudeNarrative };
}

/** Persists the report input in app data and writes json/html/pdf into `_DIT/Reports` of every project copy. */
export async function saveAndWriteReport(app: App, ctx: ReportContext): Promise<SessionReport> {
  const stored: StoredReport = { schema: 1, ...ctx };
  app.writeAppJson(nodePath.join('reports', `${ctx.sessionId}.json`), stored);
  const report = render(stored);
  for (const p of ctx.projectRoots) {
    if (!fs.existsSync(p.root)) continue;
    try {
      await writeReport(p.root, report, app.guard);
    } catch (e) {
      app.logger.warn({ err: (e as Error).message, root: p.root }, 'report write failed');
    }
  }
  return report;
}

function load(app: App, sessionId: string): StoredReport {
  try {
    return JSON.parse(fs.readFileSync(fileOf(app, sessionId), 'utf8')) as StoredReport;
  } catch (e) {
    if (e instanceof DitError) throw e;
    throw new DitError('NOT_FOUND', 'No report for this session', { sessionId });
  }
}

function all(app: App): { stored: StoredReport; report: SessionReport }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dirOf(app)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const stored = JSON.parse(
        fs.readFileSync(nodePath.join(dirOf(app), n), 'utf8'),
      ) as StoredReport;
      out.push({ stored, report: render(stored) });
    } catch {
      // unreadable entry: skipped
    }
  }
  return out.sort((a, b) =>
    b.report.session.startedAtUtc.localeCompare(a.report.session.startedAtUtc),
  );
}

export function listReports(
  app: App,
  projectId: string | undefined,
  limit: number,
): ReportSummary[] {
  return all(app)
    .filter((x) => projectId === undefined || x.stored.projectId === projectId)
    .slice(0, limit)
    .map((x) => toSummary(x.stored, x.report));
}

export function getReport(app: App, sessionId: string): ApiSessionReport {
  const stored = load(app, sessionId);
  return toApiReport(stored, render(stored));
}

export async function reportFile(
  app: App,
  sessionId: string,
  kind: 'html' | 'pdf' | 'json',
): Promise<{ body: Buffer | string; type: string }> {
  const report = render(load(app, sessionId));
  if (kind === 'json') return { body: renderJson(report), type: 'application/json; charset=utf-8' };
  if (kind === 'html') return { body: renderHtml(report), type: 'text/html; charset=utf-8' };
  return { body: await renderPdf(report), type: 'application/pdf' };
}

export function history(
  app: App,
  q: string | undefined,
  limit: number,
  cursor: string | undefined,
): HistoryResponse {
  const terms = (q ?? '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all(app).filter(({ report }) => {
    const hay = [
      report.session.projectName,
      ...report.sources.map((s) => s.cardLabel),
      ...report.destinations.map((d) => d.drive),
      ...report.exclusions.map((e) => e.path),
      ...report.problemFiles.map((e) => e.path),
    ]
      .join('\n')
      .normalize('NFC')
      .toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
  const start = cursor === undefined ? 0 : Math.max(0, Number.parseInt(cursor, 10) || 0);
  const page = hits.slice(start, start + limit);
  return {
    sessions: page.map((x) => toSummary(x.stored, x.report)),
    nextCursor: start + limit < hits.length ? String(start + limit) : null,
  };
}

async function rewrite(app: App, stored: StoredReport): Promise<SessionReport> {
  return saveAndWriteReport(app, stored);
}

/** `dit report <session> --narrative-file`: Claude's narrative, attached after the fact. */
export async function attachNarrative(
  app: App,
  sessionId: string,
  text: string,
): Promise<ApiSessionReport> {
  const stored = load(app, sessionId);
  stored.claudeNarrative = text;
  await rewrite(app, stored);
  return getReport(app, sessionId);
}

/** Adds a verification level (e.g. a later manifest re-verify) to the latest report of a project. */
export async function appendVerification(
  app: App,
  projectId: string,
  v: ReportVerification,
): Promise<void> {
  const latest = all(app).find((x) => x.stored.projectId === projectId);
  if (latest === undefined) return;
  latest.stored.input.integrity.verifications.push(v);
  await rewrite(app, latest.stored);
}
