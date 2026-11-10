import type { ApiPlan, ApiSessionReport, Job, StatusResponse } from '@dit/shared';

const GB = 1e9;
const size = (b: number): string =>
  b >= GB ? `${(b / GB).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`;

function status(s: StatusResponse): string {
  const lines = [
    `Engine ${s.engine.version} (${s.engine.platform}) up since ${s.engine.startedAt}`,
    '',
    'Sources:',
  ];
  if (s.sources.length === 0) lines.push('  (none — insert a card or `dit scan --folder <path>`)');
  for (const x of s.sources)
    lines.push(
      `  ${x.volume.volumeKey}  ${x.card?.shortLabel ?? x.folderPath ?? x.volume.label ?? ''}  [${x.sourceKind}] ${x.scan.state}` +
        (x.scan.state === 'scanned'
          ? ` · ${String(x.scan.fileCount)} files · ${size(x.scan.totalBytes)} · ${x.scan.cameras.join(', ')}`
          : ''),
    );
  lines.push('', 'Destinations:');
  if (s.destinations.length === 0) lines.push('  (none — `dit dest add <folder>`)');
  for (const d of s.destinations)
    lines.push(
      `  ${d.driveId ?? '(not initialised)'}  ${d.name}  ${d.connected ? 'connected' : 'offline'}${d.warnings.length > 0 ? ` · ${d.warnings.join('; ')}` : ''}`,
    );
  lines.push('', 'Jobs:');
  if (s.jobs.length === 0) lines.push('  (none)');
  for (const j of s.jobs)
    lines.push(
      `  ${j.jobId}  ${j.kind} ${j.state}  ${String(j.filesDone)}/${String(j.filesTotal)} files · ${j.title}`,
    );
  if (s.singleCopy.files > 0)
    lines.push('', `⚠ ${String(s.singleCopy.files)} files exist in a single verified copy`);
  return `${lines.join('\n')}\n`;
}

function plan(p: ApiPlan): string {
  const lines = [
    `Plan ${p.planId} — ${p.state}`,
    `Hash:     ${p.planHash}`,
    `Project:  ${p.projectFolderName}  (zone ${p.project.zones.map((z) => z.zone).join(' → ')}, cutoff ${p.project.dayCutoff})`,
    `Sources:  ${p.sources.map((s) => `${s.label} (${String(s.fileCount)} files)`).join(', ')}`,
    `Files:    ${String(p.items.length)} to place · ${String(p.excluded.length)} excluded · ${String(p.duplicates.length)} duplicates · ${String(p.inbox.length)} in inbox`,
    'Days:',
    ...p.days.map((d) => `  ${d.label}: ${String(d.files)} files, ${size(d.bytes)}`),
    'Cameras:',
    ...p.cameras.map(
      (c) =>
        `  ${c.label} (${c.model}) · ${String(c.items)} files · clock offset ${String(c.clock.offsetMinutes)} min`,
    ),
    'Destinations:',
    ...p.destinations.map(
      (d) =>
        `  ${d.name}: ${String(d.newFiles)} new, ${String(d.existingFiles)} present, ${String(d.conflicts)} conflicts · needs ${size(d.requiredBytes)} of ${size(d.freeBytes)} free${d.sufficient ? '' : ' — NOT ENOUGH SPACE'}`,
    ),
  ];
  if (p.blockers.length > 0) lines.push('Blockers:', ...p.blockers.map((b) => `  ✗ ${b}`));
  lines.push(p.approvable ? 'Approvable: yes' : 'Approvable: no');
  return `${lines.join('\n')}\n`;
}

function job(j: Job): string {
  const t = j.progress.totals;
  return `Job ${j.jobId} (${j.kind}) ${j.state} — ${String(t.filesVerified)}/${String(t.files)} files, ${size(t.bytesDone)} of ${size(t.bytes)}${j.error ? `\nError: ${j.error}` : ''}\n`;
}

function report(r: ApiSessionReport): string {
  return [
    `Session ${r.sessionId} — ${r.projectName}: ${r.outcome.toUpperCase()}`,
    `Copied ${String(r.summary.copiedFiles)} files (${size(r.summary.copiedBytes)}), already present ${String(r.summary.alreadyPresent)}, duplicates ${String(r.summary.duplicates)}, errors ${String(r.summary.errors)}`,
    ...r.accounting.map(
      (a) =>
        `Card ${a.cardLabel}: total ${String(a.cardTotal)} · balanced ${a.balanced ? 'yes' : 'NO'}`,
    ),
    ...r.integrity.levels.map((l) => `Verification ${l.name}: ${l.result} (${l.detail})`),
    `MHL: ${r.integrity.mhlManifests.join(', ') || '(none)'}`,
    '',
  ].join('\n');
}

export function pretty(cmd: string, result: unknown): string {
  const r = result as Record<string, unknown> | null;
  if (r !== null && typeof r === 'object') {
    if (cmd === 'status' && 'engine' in r) return status(r as unknown as StatusResponse);
    if ('planHash' in r && 'items' in r) return plan(r as unknown as ApiPlan);
    if ('jobId' in r && 'progress' in r) return job(r as unknown as Job);
    if ('sessionId' in r && 'integrity' in r) return report(r as unknown as ApiSessionReport);
  }
  return `${JSON.stringify(result, null, 2)}\n`;
}
