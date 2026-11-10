import fs from 'node:fs/promises';
import nodePath from 'node:path';
import type { FileHash, ScanEntry } from '@dit/shared';
import { foldKey } from '../naming/index.js';
import { itemIdOf } from './analyze-sources.js';
import { HashCache, mapLimit } from './file-hash.js';
import type {
  BasisDestination,
  BasisItem,
  BasisSource,
  PlannerDeps,
  RegistryHit,
} from './types.js';

/** Content candidates checked per item and destination (after the size filter). */
const MAX_CONTENT_CANDIDATES = 8;

interface Included {
  itemId: string;
  sourceId: string;
  entry: ScanEntry;
  serial: string | null;
  originalTime: string | null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function baseName(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1);
}

/** Same original name, also when the existing file carries the app's `{date}_{time}_{camera}_` prefix. */
function nameMatches(existingRel: string, originalName: string): boolean {
  const b = foldKey(baseName(existingRel));
  const o = foldKey(originalName);
  return b === o || b.endsWith(`_${o}`);
}

async function sizeOnDisk(abs: string): Promise<number | null> {
  try {
    const st = await fs.lstat(abs);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

async function safe<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch {
    return null;
  }
}

/**
 * Per-file "already copied?" decision on every destination and identical content across sources.
 * Registry: size + original name + camera serial + raw capture time + partial hash (first/last MiB) of the
 * source vs the destination copy; any doubt → full hash. Strict mode: full hash of every file, match by hash.
 * Lost registry / adopted folder: same-size files of the project folder are compared partial → full hash.
 */
export async function matchItems(
  sources: readonly BasisSource[],
  destinations: readonly BasisDestination[],
  items: Record<string, BasisItem>,
  meta: (itemId: string) => { serial: string | null; originalTime: string | null },
  deps: PlannerDeps,
  strict: boolean,
): Promise<string[][]> {
  const cache = new HashCache();
  const included: Included[] = [];
  for (const s of sources) {
    s.entries.forEach((entry, i) => {
      if (s.classifications[i]?.excludeReason !== undefined) return;
      const itemId = itemIdOf(s.input.sourceId, entry.relPath);
      included.push({ itemId, sourceId: s.input.sourceId, entry, ...meta(itemId) });
    });
  }

  const item = (id: string): BasisItem => {
    const it = items[id];
    if (it === undefined) throw new Error(`unknown item ${id}`);
    return it;
  };
  const srcPartial = async (inc: Included): Promise<string | null> => {
    try {
      const h = await cache.partial(inc.entry.absPath, inc.entry.sizeBytes);
      item(inc.itemId).partialHash = h;
      return h;
    } catch (err) {
      item(inc.itemId).readError = messageOf(err);
      return null;
    }
  };
  const srcFull = async (inc: Included): Promise<FileHash | null> => {
    try {
      const h = await cache.full(inc.entry.absPath, inc.entry.sizeBytes);
      item(inc.itemId).hash = h;
      return h;
    } catch (err) {
      item(inc.itemId).readError = messageOf(err);
      return null;
    }
  };

  const matchRegistry = async (inc: Included, d: BasisDestination): Promise<boolean> => {
    const reg = deps.registryFor(d.info.destinationId);
    if (reg === null) return false;
    const it = item(inc.itemId);
    const note = (code: 'registry-file-missing' | 'destination-copy-differs', relPath: string) => {
      it.destinationNotes.push({ destinationId: d.info.destinationId, code, relPath });
    };
    let hits: RegistryHit[];
    if (strict) {
      const h = await srcFull(inc);
      hits = h === null ? [] : reg.verifiedByHash(h).filter((x) => x.size === inc.entry.sizeBytes);
    } else {
      hits = reg
        .verifiedBySize(inc.entry.sizeBytes)
        .filter((x) => foldKey(x.originalName) === foldKey(inc.entry.name));
    }
    for (const hit of hits) {
      const abs = nodePath.join(d.info.root, hit.relPath);
      const size = await sizeOnDisk(abs);
      if (size === null) {
        note('registry-file-missing', hit.relPath);
        continue;
      }
      if (size !== hit.size) {
        note('destination-copy-differs', hit.relPath);
        continue;
      }
      const exact =
        !strict &&
        inc.serial !== null &&
        hit.cameraSerial !== null &&
        inc.serial === hit.cameraSerial &&
        inc.originalTime !== null &&
        inc.originalTime === hit.originalTime;
      if (!strict && !exact) {
        // Doubt (camera/time missing or different): decide on the full hash.
        const h = await srcFull(inc);
        if (h === null || h !== hit.hash) continue;
      }
      const sp = await srcPartial(inc);
      const dp = await safe(cache.partial(abs, size));
      if (sp !== null && sp === dp) {
        it.presence.push({
          destinationId: d.info.destinationId,
          relPath: hit.relPath,
          via: 'registry',
          registered: true,
        });
        return true;
      }
      if (sp !== null) {
        const h = it.hash ?? (await srcFull(inc));
        if (h === hit.hash) note('destination-copy-differs', hit.relPath); // copy on the drive is damaged
      }
    }
    return false;
  };

  const matchContent = async (inc: Included, d: BasisDestination): Promise<void> => {
    const size = inc.entry.sizeBytes;
    const cands = d.existingFiles
      .filter((f) => f.sizeBytes === size && (size > 0 || nameMatches(f.relPath, inc.entry.name)))
      .sort(
        (a, b) =>
          Number(nameMatches(b.relPath, inc.entry.name)) -
          Number(nameMatches(a.relPath, inc.entry.name)),
      )
      .slice(0, MAX_CONTENT_CANDIDATES);
    if (cands.length === 0) return;
    const it = item(inc.itemId);
    for (const c of cands) {
      const abs = nodePath.join(d.info.root, c.relPath);
      if (!strict) {
        const sp = await srcPartial(inc);
        if (sp === null) return;
        if ((await safe(cache.partial(abs, size))) !== sp) continue;
      }
      const sh = await srcFull(inc);
      if (sh === null) return;
      if ((await safe(cache.full(abs, size))) !== sh) continue;
      const occ = deps.registryFor(d.info.destinationId)?.occupant(c.relPath) ?? null;
      it.presence.push({
        destinationId: d.info.destinationId,
        relPath: c.relPath,
        via: 'content',
        registered: occ?.hash === sh,
      });
      return;
    }
  };

  await mapLimit(included, deps.readConcurrency ?? 4, async (inc) => {
    if (strict) await srcFull(inc);
    for (const d of destinations) {
      if (!(await matchRegistry(inc, d))) await matchContent(inc, d);
    }
  });

  // Identical content across sources (dual-slot backup, clone cards): size → partial → full hash.
  const bySize = new Map<number, Included[]>();
  for (const inc of included) {
    if (inc.entry.sizeBytes === 0) continue;
    const list = bySize.get(inc.entry.sizeBytes) ?? [];
    list.push(inc);
    bySize.set(inc.entry.sizeBytes, list);
  }
  const sets: string[][] = [];
  const order = new Map(included.map((inc, i) => [inc.itemId, i]));
  for (const list of bySize.values()) {
    if (new Set(list.map((l) => l.sourceId)).size < 2) continue;
    const byFull = new Map<string, Included[]>();
    const partials = await mapLimit(list, deps.readConcurrency ?? 4, srcPartial);
    const counts = new Map<string, Set<string>>();
    list.forEach((l, i) => {
      const p = partials[i];
      if (p === null || p === undefined) return;
      const s = counts.get(p) ?? new Set<string>();
      s.add(l.sourceId);
      counts.set(p, s);
    });
    const needFull = list.filter((_, i) => {
      const p = partials[i];
      return p !== null && p !== undefined && (counts.get(p)?.size ?? 0) >= 2;
    });
    const fulls = await mapLimit(needFull, deps.readConcurrency ?? 4, srcFull);
    needFull.forEach((l, i) => {
      const h = fulls[i];
      if (h === null || h === undefined) return;
      const g = byFull.get(h) ?? [];
      g.push(l);
      byFull.set(h, g);
    });
    for (const g of byFull.values()) {
      if (new Set(g.map((x) => x.sourceId)).size < 2) continue;
      sets.push(g.map((x) => x.itemId).sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)));
    }
  }
  return sets.sort((a, b) => (order.get(a[0] ?? '') ?? 0) - (order.get(b[0] ?? '') ?? 0));
}
