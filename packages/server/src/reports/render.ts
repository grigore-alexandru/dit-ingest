import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionReport } from '@dit/shared';
import { reportSections, STATUS_LABEL } from './format.js';

export function renderJson(report: SessionReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const CSS = `
:root{--fg:#111;--muted:#666;--line:#ccc;--accent:#0b57d0;--bg:#fff}
*{box-sizing:border-box}
body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg);margin:0 auto;max-width:960px;padding:24px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;border-bottom:1px solid var(--line);padding-bottom:4px}
.meta{color:var(--muted)}
.status{display:inline-block;padding:2px 12px;border:2px solid var(--fg);font-weight:700;letter-spacing:.05em}
.status.red{background:var(--accent);color:#fff;border-color:var(--accent)}
.status.yellow{border-style:dashed}
table{border-collapse:collapse;width:100%;margin:6px 0}th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top;word-break:break-word}
th{background:#f2f2f2}
ul{margin:4px 0;padding-left:20px}
@media print{body{max-width:none;padding:0}h2{break-after:avoid}table,tr{break-inside:avoid}}
`;

/** Self-contained HTML: inline CSS, no scripts, no external assets. */
export function renderHtml(report: SessionReport): string {
  const parts = reportSections(report).map((sec) => {
    const lines = (sec.lines ?? []).map((l) => `<p>${esc(l)}</p>`).join('');
    const t = sec.table;
    const table = t
      ? `<table><thead><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows
          .map((row) => `<tr>${row.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`
      : '';
    return `<section><h2>${esc(sec.title)}</h2>${lines}${table}</section>`;
  });
  const reasons = report.statusReasons.length
    ? `<ul>${report.statusReasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`
    : '';
  const s = report.session;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DIT report – ${esc(s.projectName)} – ${esc(s.sessionId)}</title><style>${CSS}</style></head>
<body><header><h1>DIT Ingest session report</h1>
<p class="meta">Project: ${esc(s.projectName)} · Session: ${esc(s.sessionId)}</p>
<p><span class="status ${report.status}">${STATUS_LABEL[report.status]}</span></p>${reasons}</header>
${parts.join('\n')}
</body></html>
`;
}

const FONT_DIR = nodePath.resolve(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '../../assets/fonts',
);

interface PdfMakeLike {
  addFonts(f: Record<string, Record<string, string>>): void;
  setLocalAccessPolicy(cb: (p: string) => boolean): void;
  setUrlAccessPolicy(cb: (u: string) => boolean): void;
  createPdf(def: Record<string, unknown>): { getBuffer(): Promise<Buffer> };
}

let pdfmake: PdfMakeLike | undefined;
function getPdfMake(): PdfMakeLike {
  if (pdfmake) return pdfmake;
  const pm = createRequire(import.meta.url)('pdfmake') as PdfMakeLike;
  pm.addFonts({
    Roboto: {
      normal: nodePath.join(FONT_DIR, 'Roboto-Regular.ttf'),
      bold: nodePath.join(FONT_DIR, 'Roboto-Medium.ttf'),
      italics: nodePath.join(FONT_DIR, 'Roboto-Italic.ttf'),
      bolditalics: nodePath.join(FONT_DIR, 'Roboto-MediumItalic.ttf'),
    },
  });
  pm.setLocalAccessPolicy((p) => nodePath.resolve(p).startsWith(FONT_DIR));
  pm.setUrlAccessPolicy(() => false);
  pdfmake = pm;
  return pm;
}

export async function renderPdf(report: SessionReport): Promise<Buffer> {
  const accent = '#0b57d0';
  const content: unknown[] = [
    { text: 'DIT Ingest session report', style: 'h1' },
    {
      text: `Project: ${report.session.projectName} · Session: ${report.session.sessionId}`,
      color: '#666',
    },
    {
      text: STATUS_LABEL[report.status],
      bold: true,
      fontSize: 14,
      margin: [0, 6, 0, 2],
      color: report.status === 'red' ? accent : '#111',
    },
    ...report.statusReasons.map((r) => ({ text: `• ${r}`, fontSize: 9 })),
  ];
  for (const sec of reportSections(report)) {
    content.push({ text: sec.title, style: 'h2' });
    for (const l of sec.lines ?? []) content.push({ text: l, margin: [0, 0, 0, 3] });
    if (sec.table) {
      content.push({
        table: {
          headerRows: 1,
          widths: sec.table.head.map(() => '*'),
          body: [
            sec.table.head.map((h) => ({ text: h, bold: true, fillColor: '#eeeeee' })),
            ...sec.table.rows.map((row) => row.map((c) => ({ text: c }))),
          ],
        },
        layout: { hLineColor: () => '#cccccc', vLineColor: () => '#cccccc' },
        fontSize: 8,
        margin: [0, 2, 0, 4],
      });
    }
  }
  const doc = getPdfMake().createPdf({
    info: { title: `DIT report ${report.session.sessionId}` },
    defaultStyle: { font: 'Roboto', fontSize: 10 },
    pageMargins: [40, 40, 40, 40],
    styles: {
      h1: { fontSize: 18, bold: true },
      h2: { fontSize: 12, bold: true, margin: [0, 12, 0, 4] },
    },
    content,
  });
  return doc.getBuffer();
}
