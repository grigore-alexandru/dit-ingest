import nodePath from 'node:path';
import { writeGeneration, type MhlCreator, type MhlEntry } from '../mhl/index.js';
import { messageOf } from './errors.js';
import { readJournal, recordKey, type Journal, type RenameInfo } from './journal.js';
import type { WriteGuard } from './types.js';

export interface SessionMhlResult {
  destinationId: string;
  projectRoot: string;
  manifestPath?: string;
  entries: number;
  error?: string;
}

/**
 * Step 12 at session end: one ASC MHL generation per (destination, project folder) holding every file of
 * the session that was committed and not yet written to a generation. Rebuilt from the journal, so entries
 * survive crashes and resumed jobs.
 */
export async function writeSessionMhl(opts: {
  journal: Journal;
  jobId: string;
  guard: WriteGuard;
  creator: MhlCreator;
  nowUtc: string;
  /** Only destinations whose roots are reachable. */
  isAvailable(destinationId: string): boolean;
}): Promise<SessionMhlResult[]> {
  const records = readJournal(opts.journal.path);
  const committed = new Set<string>();
  const manifested = new Set<string>();
  const renamed = new Map<string, RenameInfo>();
  for (const r of records) {
    if (r.t === 'committed') for (const [i, d] of r.keys) committed.add(recordKey(i, d));
    else if (r.t === 'mhl') for (const [i, d] of r.keys) manifested.add(recordKey(i, d));
    else if (r.t === 'renamed') renamed.set(recordKey(r.record.itemId, r.record.destinationId), r);
  }

  const groups = new Map<
    string,
    { destinationId: string; projectRoot: string; infos: RenameInfo[] }
  >();
  for (const [key, info] of renamed) {
    if (!committed.has(key) || manifested.has(key)) continue;
    if (!opts.isAvailable(info.record.destinationId)) continue;
    const projectRoot = nodePath.join(info.destRoot, ...info.projectRelRoot.split('/'));
    const gk = `${info.record.destinationId}\u0000${projectRoot}`;
    let g = groups.get(gk);
    if (!g) {
      g = { destinationId: info.record.destinationId, projectRoot, infos: [] };
      groups.set(gk, g);
    }
    g.infos.push(info);
  }

  const results: SessionMhlResult[] = [];
  for (const g of groups.values()) {
    const prefix = `${g.infos[0]?.projectRelRoot ?? ''}/`;
    // Two items recognized as the same already-present file share one path: list it once.
    const unique = [...new Map(g.infos.map((i) => [i.record.relPath, i])).values()];
    const entries: MhlEntry[] = unique.map((i) => ({
      relPath: i.record.relPath.slice(prefix.length),
      sizeBytes: i.record.sizeBytes,
      mtimeUtc: new Date(i.mtimeMs).toISOString(),
      xxh128: i.record.xxh128,
      action: 'original',
      hashDateUtc: i.record.verifiedAtUtc,
    }));
    try {
      const res = await writeGeneration({
        projectRoot: g.projectRoot,
        entries,
        creator: opts.creator,
        process: 'transfer',
        ignore: [],
        nowUtc: opts.nowUtc,
        guard: opts.guard,
      });
      opts.journal.append({
        t: 'mhl',
        jobId: opts.jobId,
        destinationId: g.destinationId,
        projectRoot: g.projectRoot,
        manifestPath: res.manifestPath,
        keys: g.infos.map((i) => [i.record.itemId, i.record.destinationId]),
      });
      opts.journal.sync();
      results.push({
        destinationId: g.destinationId,
        projectRoot: g.projectRoot,
        manifestPath: res.manifestPath,
        entries: entries.length,
      });
    } catch (e) {
      results.push({
        destinationId: g.destinationId,
        projectRoot: g.projectRoot,
        entries: entries.length,
        error: messageOf(e),
      });
    }
  }
  return results;
}
