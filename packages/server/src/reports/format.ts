import type { SessionReport } from '@dit/shared';

export function fmtBytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i += 1;
  }
  return `${i === 0 ? String(v) : v.toFixed(2)} ${units[i] ?? 'B'}`;
}

export function fmtSpeed(bps: number): string {
  return `${(bps / 1e6).toFixed(1)} MB/s`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h > 0 ? `${String(h)} h ` : ''}${String(m)} min ${String(s % 60)} s`;
}

export function fmtOffset(seconds: number): string {
  const sign = seconds < 0 ? '-' : '+';
  const a = Math.abs(seconds);
  const hh = String(Math.floor(a / 3600)).padStart(2, '0');
  const mm = String(Math.floor((a % 3600) / 60)).padStart(2, '0');
  const ss = String(a % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}:${ss}`;
}

export const STATUS_LABEL = { green: 'GREEN', yellow: 'YELLOW', red: 'RED' } as const;

export interface Table {
  head: string[];
  rows: string[][];
}

export interface Section {
  title: string;
  /** Plain paragraphs shown before the table. */
  lines?: string[] | undefined;
  table?: Table | undefined;
}

/** Single source of section content so HTML and PDF always show the same facts. */
export function reportSections(r: SessionReport): Section[] {
  const a = r.accounting;
  const s = r.summary;
  const sections: Section[] = [
    {
      title: 'Sources',
      table: {
        head: ['Card', 'Serial', 'Capacity', 'Generation', 'Reader', 'Files'],
        rows: r.sources.map((x) => [
          x.cardLabel,
          x.serial,
          fmtBytes(x.capacityBytes),
          String(x.generation),
          x.reader,
          String(x.totalFiles),
        ]),
      },
    },
    {
      title: 'Destinations',
      table: {
        head: ['Drive', 'File system', 'Free before', 'Free after', 'Used'],
        rows: r.destinations.map((d) => [
          d.drive,
          d.fileSystem,
          fmtBytes(d.freeBeforeBytes),
          fmtBytes(d.freeAfterBytes),
          fmtBytes(d.usedBytes),
        ]),
      },
    },
    {
      title: 'Summary',
      table: {
        head: ['Category', 'Files', 'Bytes'],
        rows: (
          [
            ['Copied', s.copied],
            ['Already present', s.alreadyPresent],
            ['Duplicates', s.duplicates],
            ['Excluded', s.excluded],
            ['Failed', s.failed],
            ['Unreadable', s.unreadable],
          ] as const
        ).map(([label, row]) => [label, String(row.count), fmtBytes(row.bytes)]),
      },
      lines: [`Retries: ${String(s.retries)}`],
    },
    {
      title: 'Exclusions and problem files',
      lines: r.exclusions.length + r.problemFiles.length === 0 ? ['None.'] : undefined,
      table:
        r.exclusions.length + r.problemFiles.length === 0
          ? undefined
          : {
              head: ['File', 'State', 'Reason'],
              rows: [
                ...r.exclusions.map((e) => [e.path, 'excluded', e.reason]),
                ...r.problemFiles.map((p) => [
                  p.path,
                  p.status === 'failed' ? 'failed' : 'unreadable',
                  p.reason,
                ]),
              ],
            },
    },
    {
      title: 'Retries',
      lines: r.retries.length === 0 ? ['None.'] : undefined,
      table:
        r.retries.length === 0
          ? undefined
          : {
              head: ['File', 'Attempts', 'Result', 'Reason'],
              rows: r.retries.map((x) => [
                x.path,
                String(x.attempts),
                x.outcome === 'succeeded' ? 'succeeded' : 'failed',
                x.reason ?? '',
              ]),
            },
    },
    {
      title: 'Card accounting',
      lines: [
        `Total on card: ${String(a.total)}`,
        `Copied ${String(a.copied)} + already present ${String(a.alreadyPresent)} + duplicates ${String(a.duplicates)} + excluded ${String(a.excluded)} + failed ${String(a.failed)} + unreadable ${String(a.unreadable)} = ${String(a.sum)}`,
        a.closes
          ? 'The sum closes.'
          : `THE SUM DOES NOT CLOSE: total ${String(a.total)} ≠ ${String(a.sum)}.`,
      ],
    },
    {
      title: 'Time corrections',
      lines: r.timeCorrections.length === 0 ? ['No corrections applied.'] : undefined,
      table:
        r.timeCorrections.length === 0
          ? undefined
          : {
              head: ['Camera', 'Offset', 'Source'],
              rows: r.timeCorrections.map((t) => [t.camera, fmtOffset(t.offsetSeconds), t.source]),
            },
    },
    {
      title: 'Integrity',
      lines: [
        `Hash algorithm: ${r.integrity.hashAlgorithm}`,
        `MHL manifest: ${r.integrity.mhlFiles.length > 0 ? r.integrity.mhlFiles.join(', ') : '(none)'}`,
      ],
      table: {
        head: ['Verification level', 'Result', 'Checked', 'Failed', 'Note'],
        rows: r.integrity.verifications.map((v) => [
          v.level,
          { pass: 'passed', fail: 'FAILED', skipped: 'skipped' }[v.result],
          String(v.filesChecked),
          String(v.filesFailed),
          v.note ?? '',
        ]),
      },
    },
    {
      title: 'Timings',
      lines: [
        `Start: ${r.timings.startedAtUtc}`,
        `End: ${r.timings.finishedAtUtc}`,
        `Duration: ${fmtDuration(r.timings.durationMs)}`,
      ],
      table: {
        head: ['Drive', 'Bytes', 'Duration', 'Average speed'],
        rows: r.timings.perDrive.map((t) => [
          t.drive,
          fmtBytes(t.bytes),
          fmtDuration(t.durationMs),
          fmtSpeed(t.avgBytesPerSecond),
        ]),
      },
    },
    {
      title: 'Narrative (from the structured log)',
      lines: r.narrative.length === 0 ? ['No events recorded.'] : r.narrative.map((p) => p.text),
    },
  ];
  if (r.claudeNarrative !== undefined) {
    sections.push({ title: "Claude's narrative", lines: r.claudeNarrative.split(/\n{2,}/) });
  }
  return sections;
}
