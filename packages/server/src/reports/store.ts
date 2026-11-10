import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { SessionReport, WriteGuard } from '@dit/shared';
import { DitError } from '../errors/index.js';
import { renderHtml, renderJson, renderPdf } from './render.js';

export interface WrittenReport {
  baseName: string;
  json: string;
  html: string;
  pdf: string;
}

export function reportsDir(projectRoot: string): string {
  return nodePath.join(projectRoot, '_DIT', 'Reports');
}

/** `2026-11-05T14:03:09.000Z` -> `2026-11-05_140309Z`. */
function stamp(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(iso);
  if (!m) throw new DitError('INVALID_INPUT', `Invalid UTC timestamp: ${iso}`, { iso });
  return `${m[1] ?? ''}_${m[2] ?? ''}${m[3] ?? ''}${m[4] ?? ''}Z`;
}

function safeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
}

export function reportBaseName(report: SessionReport): string {
  return `${stamp(report.session.startedAtUtc)}_${safeSegment(report.session.sessionId)}`;
}

/** Guard-checked temp file in the same dir, fsync, rename over the target. */
async function atomicWrite(
  target: string,
  data: string | Buffer,
  guard: WriteGuard,
): Promise<void> {
  const tmp = `${target}.${randomUUID()}.tmp`;
  guard.assertWritable(target);
  guard.assertWritable(tmp);
  const handle = await fs.open(tmp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

async function writeAll(
  dir: string,
  report: SessionReport,
  guard: WriteGuard,
): Promise<WrittenReport> {
  const baseName = reportBaseName(report);
  const out: WrittenReport = {
    baseName,
    json: nodePath.join(dir, `${baseName}.json`),
    html: nodePath.join(dir, `${baseName}.html`),
    pdf: nodePath.join(dir, `${baseName}.pdf`),
  };
  guard.assertWritable(dir);
  await fs.mkdir(dir, { recursive: true });
  const pdf = await renderPdf(report);
  await atomicWrite(out.pdf, pdf, guard);
  await atomicWrite(out.html, renderHtml(report), guard);
  // JSON last: it is the index of the report set (listReports/searchHistory read only JSON).
  await atomicWrite(out.json, renderJson(report), guard);
  return out;
}

export function writeReport(
  projectRoot: string,
  report: SessionReport,
  guard: WriteGuard,
): Promise<WrittenReport> {
  return writeAll(reportsDir(projectRoot), report, guard);
}

export interface ReportListing {
  file: string;
  report: SessionReport;
}

/** Reports sorted newest first (by file name, which starts with the UTC timestamp). Unreadable JSONs are skipped. */
export async function listReports(projectRoot: string): Promise<ReportListing[]> {
  const dir = reportsDir(projectRoot);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: ReportListing[] = [];
  for (const n of names
    .filter((x) => x.endsWith('.json'))
    .sort()
    .reverse()) {
    try {
      const report = JSON.parse(await fs.readFile(nodePath.join(dir, n), 'utf8')) as SessionReport;
      if ((report as { schemaVersion?: number }).schemaVersion !== 1) continue;
      out.push({ file: nodePath.join(dir, n), report });
    } catch {
      /* corrupt or foreign json: ignore */
    }
  }
  return out;
}

function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function haystack(r: SessionReport): string {
  return fold(
    [
      r.session.sessionId,
      r.session.projectName,
      r.status,
      r.sources.flatMap((s) => [s.cardLabel, s.serial, s.reader]),
      r.destinations.map((d) => d.drive),
      r.exclusions.flatMap((e) => [e.path, e.reason]),
      r.problemFiles.flatMap((p) => [p.path, p.reason]),
      r.retries.map((x) => x.path),
      r.timeCorrections.map((t) => t.camera),
      r.integrity.mhlFiles,
      r.events.flatMap((e) => [e.subject, e.decision, e.reason]),
      r.claudeNarrative ?? '',
    ]
      .flat()
      .join('\n'),
  );
}

/** All whitespace-separated terms must appear (case- and diacritic-insensitive). Empty query matches all. */
export async function searchHistory(projectRoot: string, query: string): Promise<ReportListing[]> {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  const all = await listReports(projectRoot);
  return all.filter((l) => {
    const h = haystack(l.report);
    return terms.every((t) => h.includes(t));
  });
}

/**
 * Attaches Claude's narrative to an existing report and rewrites json/html/pdf atomically.
 * `reportsDirPath` is the `_DIT/Reports` directory; the report is found by session id.
 */
export async function attachNarrative(
  reportsDirPath: string,
  sessionId: string,
  text: string,
  guard: WriteGuard,
): Promise<WrittenReport> {
  const projectRoot = nodePath.resolve(reportsDirPath, '..', '..');
  const found = (await listReports(projectRoot)).find(
    (l) => l.report.session.sessionId === sessionId,
  );
  if (!found || nodePath.dirname(found.file) !== nodePath.resolve(reportsDirPath)) {
    throw new DitError('NOT_FOUND', `No report for session ${sessionId}`, {
      sessionId,
      reportsDirPath,
    });
  }
  return writeAll(
    nodePath.resolve(reportsDirPath),
    { ...found.report, claudeNarrative: text },
    guard,
  );
}
