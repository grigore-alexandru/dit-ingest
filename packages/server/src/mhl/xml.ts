import { XMLParser } from 'fast-xml-parser';
import { DitError } from '../errors/index.js';
import type { MhlAction, ParsedEntry, ParsedGeneration } from './types.js';

/** XML 1.0 cannot carry C0 controls (except TAB/LF/CR; CR is normalised away by parsers), U+FFFE/F or lone surrogates. */
export function assertXmlSafe(text: string, what: string): void {
  // eslint-disable-next-line no-control-regex
  const controls = /[\u0000-\u0008\u000B-\u001F\uFFFE\uFFFF]/;
  if (
    controls.test(text) ||
    text.includes('\r') ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)
  ) {
    throw new DitError(
      'INVALID_INPUT',
      `${what} contains characters not representable in XML 1.0`,
      {
        value: text,
      },
    );
  }
}

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(text: string): string {
  return esc(text).replace(/"/g, '&quot;');
}

export function isoUtc(d: Date | string, what: string): string {
  const date = typeof d === 'string' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) {
    throw new DitError('INVALID_INPUT', `Invalid date for ${what}`, { value: String(d) });
  }
  return date.toISOString();
}

export interface ManifestXmlInput {
  creationDate: string;
  creator: { tool: string; version: string; hostname: string };
  comment?: string;
  process: string;
  ignore: string[];
  entries: {
    path: string;
    size: number;
    mtime: string;
    xxh128: string;
    action: MhlAction;
    hashDate: string;
    previousPath?: string;
  }[];
}

export function buildManifestXml(m: ManifestXmlInput): string {
  const L: string[] = [];
  L.push('<?xml version="1.0" encoding="UTF-8"?>');
  L.push('<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">');
  L.push('  <creatorinfo>');
  L.push(`    <creationdate>${m.creationDate}</creationdate>`);
  L.push(`    <hostname>${esc(m.creator.hostname)}</hostname>`);
  L.push(`    <tool version="${escAttr(m.creator.version)}">${esc(m.creator.tool)}</tool>`);
  if (m.comment) L.push(`    <comment>${esc(m.comment)}</comment>`);
  L.push('  </creatorinfo>');
  L.push('  <processinfo>');
  L.push(`    <process>${m.process}</process>`);
  L.push('    <ignore>');
  for (const p of m.ignore) L.push(`      <pattern>${esc(p)}</pattern>`);
  L.push('    </ignore>');
  L.push('  </processinfo>');
  L.push('  <hashes>');
  for (const e of m.entries) {
    L.push('    <hash>');
    L.push(
      `      <path size="${String(e.size)}" lastmodificationdate="${e.mtime}">${esc(e.path)}</path>`,
    );
    L.push(`      <xxh128 action="${e.action}" hashdate="${e.hashDate}">${e.xxh128}</xxh128>`);
    if (e.previousPath !== undefined) {
      L.push(`      <previousPath>${esc(e.previousPath)}</previousPath>`);
    }
    L.push('    </hash>');
  }
  L.push('  </hashes>');
  L.push('</hashlist>');
  return L.join('\n') + '\n';
}

export function buildChainXml(
  items: readonly { sequenceNr: number; fileName: string; c4: string }[],
): string {
  const L = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">',
  ];
  for (const i of items) {
    L.push(`  <hashlist sequencenr="${String(i.sequenceNr)}">`);
    L.push(`    <path>${esc(i.fileName)}</path>`);
    L.push(`    <c4>${i.c4}</c4>`);
    L.push('  </hashlist>');
  }
  L.push('</ascmhldirectory>');
  return L.join('\n') + '\n';
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  removeNSPrefix: true,
  processEntities: true,
  isArray: (_name, jpath) =>
    [
      'hashlist.hashes.hash',
      'hashlist.processinfo.ignore.pattern',
      'ascmhldirectory.hashlist',
    ].includes(jpath),
});

type Node = Record<string, unknown>;
const asNode = (v: unknown): Node => (v !== null && typeof v === 'object' ? (v as Node) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
function text(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (v !== null && typeof v === 'object') {
    const t = (v as Node)['#text'];
    return typeof t === 'string' ? t : undefined;
  }
  return undefined;
}
function attr(v: unknown, name: string): string | undefined {
  const a = asNode(v)[`@_${name}`];
  return typeof a === 'string' ? a : undefined;
}

export function parseChainXml(xml: string): { sequenceNr: number; fileName: string; c4: string }[] {
  const root = asNode(asNode(parser.parse(xml)).ascmhldirectory);
  return arr(root.hashlist).map((h, i) => {
    const n = asNode(h);
    return {
      sequenceNr: Number(attr(h, 'sequencenr') ?? i + 1),
      fileName: (text(n.path) ?? '').trim(),
      c4: (text(n.c4) ?? '').trim(),
    };
  });
}

export function parseManifestXml(
  xml: string,
  sequenceNr: number,
  fileName: string,
): ParsedGeneration {
  const root = asNode(asNode(parser.parse(xml)).hashlist);
  const ci = asNode(root.creatorinfo);
  const pi = asNode(root.processinfo);
  const hashes = asNode(root.hashes);
  const entries: ParsedEntry[] = [];
  for (const h of arr(hashes.hash)) {
    const n = asNode(h);
    const p = n.path;
    const path = text(p);
    if (path === undefined) continue;
    const entry: ParsedEntry = { path };
    const size = attr(p, 'size');
    if (size !== undefined) entry.size = Number(size);
    const lm = attr(p, 'lastmodificationdate');
    if (lm !== undefined) entry.lastModified = lm;
    const x = n.xxh128;
    const xv = text(x)?.trim();
    if (xv !== undefined) {
      entry.xxh128 = xv;
      const action = attr(x, 'action');
      if (action === 'original' || action === 'verified' || action === 'failed')
        entry.action = action;
      const hd = attr(x, 'hashdate');
      if (hd !== undefined) entry.hashDate = hd;
    }
    const prev = text(n.previousPath);
    if (prev !== undefined) entry.previousPath = prev;
    entries.push(entry);
  }
  const tool = ci.tool;
  const gen: ParsedGeneration = {
    sequenceNr,
    fileName,
    creationDate: (text(ci.creationdate) ?? '').trim(),
    hostname: (text(ci.hostname) ?? '').trim(),
    tool: (text(tool) ?? '').trim(),
    process: (text(pi.process) ?? '').trim(),
    ignore: arr(asNode(pi.ignore).pattern).map((p) => text(p) ?? ''),
    entries,
  };
  const tv = attr(tool, 'version');
  if (tv !== undefined) gen.toolVersion = tv;
  return gen;
}
