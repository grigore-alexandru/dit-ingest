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

export const STATUS_LABEL = { green: 'VERDE', yellow: 'GALBEN', red: 'ROȘU' } as const;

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
      title: 'Surse',
      table: {
        head: ['Card', 'Serial', 'Capacitate', 'Generație', 'Cititor', 'Fișiere'],
        rows: r.sources.map((x) => [x.cardLabel, x.serial, fmtBytes(x.capacityBytes), String(x.generation), x.reader, String(x.totalFiles)]),
      },
    },
    {
      title: 'Destinații',
      table: {
        head: ['Drive', 'Sistem de fișiere', 'Spațiu înainte', 'Spațiu după', 'Folosit'],
        rows: r.destinations.map((d) => [d.drive, d.fileSystem, fmtBytes(d.freeBeforeBytes), fmtBytes(d.freeAfterBytes), fmtBytes(d.usedBytes)]),
      },
    },
    {
      title: 'Rezumat',
      table: {
        head: ['Categorie', 'Fișiere', 'Bytes'],
        rows: (
          [
            ['Copiate', s.copied],
            ['Deja existente', s.alreadyPresent],
            ['Duplicate', s.duplicates],
            ['Excluse', s.excluded],
            ['Erori', s.failed],
            ['Ilizibile', s.unreadable],
          ] as const
        ).map(([label, row]) => [label, String(row.count), fmtBytes(row.bytes)]),
      },
      lines: [`Reîncercări: ${String(s.retries)}`],
    },
    {
      title: 'Excluderi și probleme pe fișier',
      lines: r.exclusions.length + r.problemFiles.length === 0 ? ['Niciuna.'] : undefined,
      table:
        r.exclusions.length + r.problemFiles.length === 0
          ? undefined
          : {
              head: ['Fișier', 'Stare', 'Motiv'],
              rows: [
                ...r.exclusions.map((e) => [e.path, 'exclus', e.reason]),
                ...r.problemFiles.map((p) => [p.path, p.status === 'failed' ? 'eroare' : 'ilizibil', p.reason]),
              ],
            },
    },
    {
      title: 'Reîncercări',
      lines: r.retries.length === 0 ? ['Niciuna.'] : undefined,
      table:
        r.retries.length === 0
          ? undefined
          : {
              head: ['Fișier', 'Încercări', 'Rezultat', 'Motiv'],
              rows: r.retries.map((x) => [x.path, String(x.attempts), x.outcome === 'succeeded' ? 'reușit' : 'eșuat', x.reason ?? '']),
            },
    },
    {
      title: 'Contabilitatea cardului',
      lines: [
        `Total pe card: ${String(a.total)}`,
        `Copiate ${String(a.copied)} + deja existente ${String(a.alreadyPresent)} + duplicate ${String(a.duplicates)} + excluse ${String(a.excluded)} + erori ${String(a.failed)} + ilizibile ${String(a.unreadable)} = ${String(a.sum)}`,
        a.closes ? 'Suma se închide.' : `SUMA NU SE ÎNCHIDE: total ${String(a.total)} ≠ ${String(a.sum)}.`,
      ],
    },
    {
      title: 'Corecții de timp',
      lines: r.timeCorrections.length === 0 ? ['Nicio corecție aplicată.'] : undefined,
      table:
        r.timeCorrections.length === 0
          ? undefined
          : {
              head: ['Cameră', 'Offset', 'Sursa'],
              rows: r.timeCorrections.map((t) => [t.camera, fmtOffset(t.offsetSeconds), t.source]),
            },
    },
    {
      title: 'Integritate',
      lines: [
        `Algoritm de hash: ${r.integrity.hashAlgorithm}`,
        `Manifest MHL: ${r.integrity.mhlFiles.length > 0 ? r.integrity.mhlFiles.join(', ') : '(niciunul)'}`,
      ],
      table: {
        head: ['Nivel de verificare', 'Rezultat', 'Verificate', 'Eșuate', 'Notă'],
        rows: r.integrity.verifications.map((v) => [
          v.level,
          { pass: 'trecut', fail: 'EȘUAT', skipped: 'sărit' }[v.result],
          String(v.filesChecked),
          String(v.filesFailed),
          v.note ?? '',
        ]),
      },
    },
    {
      title: 'Timpi',
      lines: [`Start: ${r.timings.startedAtUtc}`, `Final: ${r.timings.finishedAtUtc}`, `Durată: ${fmtDuration(r.timings.durationMs)}`],
      table: {
        head: ['Drive', 'Bytes', 'Durată', 'Viteză medie'],
        rows: r.timings.perDrive.map((t) => [t.drive, fmtBytes(t.bytes), fmtDuration(t.durationMs), fmtSpeed(t.avgBytesPerSecond)]),
      },
    },
    {
      title: 'Narațiune (din jurnalul structurat)',
      lines: r.narrative.length === 0 ? ['Niciun eveniment înregistrat.'] : r.narrative.map((p) => p.text),
    },
  ];
  if (r.claudeNarrative !== undefined) {
    sections.push({ title: 'Narațiunea lui Claude', lines: r.claudeNarrative.split(/\n{2,}/) });
  }
  return sections;
}
