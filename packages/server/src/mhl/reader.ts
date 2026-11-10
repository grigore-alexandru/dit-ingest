import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { c4id } from './c4.js';
import {
  ASCMHL_DIR,
  CHAIN_FILE,
  type ChainProblem,
  type MhlAction,
  type MhlHistory,
  type ParsedGeneration,
} from './types.js';
import { parseChainXml, parseManifestXml } from './xml.js';

const MHL_NAME = /^(\d{4,})(?:_(.+))?\.mhl$/;

async function readIfExists(p: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

/** Reads every generation in `<projectRoot>/ascmhl` and validates the chain (C4 of each manifest's bytes). */
export async function readHistory(projectRoot: string): Promise<MhlHistory> {
  const dir = nodePath.join(projectRoot, ASCMHL_DIR);
  let names: string[] = [];
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }

  const onDisk = names
    .filter((n) => n.endsWith('.mhl') && !n.startsWith('._') && !n.startsWith('.~'))
    .map((n) => ({ name: n, m: MHL_NAME.exec(n) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
    .map((x) => ({ name: x.name, seq: Number(x.m[1]) }))
    .sort((a, b) => a.seq - b.seq);

  const generations: ParsedGeneration[] = [];
  const bytesByName = new Map<string, Buffer>();
  for (const f of onDisk) {
    const bytes = await fs.readFile(nodePath.join(dir, f.name));
    bytesByName.set(f.name, bytes);
    generations.push(parseManifestXml(bytes.toString('utf8'), f.seq, f.name));
  }

  const problems: ChainProblem[] = [];
  const chainBytes = await readIfExists(nodePath.join(dir, CHAIN_FILE));
  const present = chainBytes !== undefined;
  let maxChainSeq = 0;
  if (chainBytes) {
    const chain = parseChainXml(chainBytes.toString('utf8'));
    const chained = new Set<string>();
    chain.forEach((c, i) => {
      chained.add(c.fileName);
      maxChainSeq = Math.max(maxChainSeq, c.sequenceNr);
      if (c.sequenceNr !== i + 1) {
        problems.push({
          kind: 'sequence-gap',
          fileName: c.fileName,
          detail: `expected sequencenr ${String(i + 1)}, found ${String(c.sequenceNr)}`,
        });
      }
      const bytes = bytesByName.get(c.fileName);
      if (!bytes) {
        problems.push({ kind: 'missing-manifest', fileName: c.fileName });
      } else if (c4id(bytes) !== c.c4) {
        problems.push({ kind: 'c4-mismatch', fileName: c.fileName });
      }
    });
    for (const f of onDisk) {
      if (!chained.has(f.name)) problems.push({ kind: 'unchained-manifest', fileName: f.name });
    }
  } else if (onDisk.length > 0) {
    for (const f of onDisk) problems.push({ kind: 'unchained-manifest', fileName: f.name });
  }

  const maxDisk = onDisk.at(-1)?.seq ?? 0;
  return {
    generations,
    chain: { present, ok: problems.length === 0, problems },
    nextSequenceNr: Math.max(maxChainSeq, maxDisk) + 1,
    latestHashes() {
      const map = new Map<string, { xxh128: string; action: MhlAction }>();
      for (const g of generations) {
        for (const e of g.entries) {
          if (e.previousPath !== undefined) map.delete(e.previousPath);
          if (e.xxh128 !== undefined && e.action !== undefined) {
            map.set(e.path, { xxh128: e.xxh128, action: e.action });
          }
        }
      }
      return map;
    },
  };
}
