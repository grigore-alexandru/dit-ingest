import type { CardHealth, FrozenPlan } from '@dit/shared';
import type { VerifiedRecord } from '../engine/index.js';

/**
 * What is known about verified copies of source files (G7). Rebuilt after a restart from the frozen plan and
 * the session journal, so a finished job is not forgotten with the process.
 */

export interface VerifiedTarget {
  driveId: string;
  /** Physical disk of the drive when the copy was made. */
  diskAtCopy: string;
  /** Relative to the destination root. */
  relPath: string;
  hash: string;
}

/** A verified copy made by Sync, identified by its content. */
export interface SyncedCopy extends VerifiedTarget {
  sizeBytes: number;
}

/** One source file and the destinations holding a verified copy of it. */
export interface ItemCopies {
  sourceId: string;
  cardId: string | null;
  generation: number | null;
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
  targets: Map<string, VerifiedTarget>;
}

/** One ingest job, as far as copies are concerned. */
export interface CopyRun {
  createdAt: string;
  failed: boolean;
  cardIds: ReadonlySet<string>;
  copies: ReadonlyMap<string, ItemCopies>;
}

/** A media file found on a card when it was last read. */
export interface CardFile {
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface DriveProbe {
  /** Identity of the physical disk behind a copy, as of now when the drive is connected. */
  diskOf(target: VerifiedTarget): string;
  /** Whether the copy can be seen on its connected drive right now. */
  stillThere(target: VerifiedTarget, sizeBytes: number): boolean;
  /** Copies of the same content made after the ingest (by Sync). */
  laterCopies?(hash: string, sizeBytes: number): readonly VerifiedTarget[];
}

/** Every recorded copy of a source file: made by the ingest job, or later from one of its copies. */
export function allCopies(c: ItemCopies, probe: DriveProbe): VerifiedTarget[] {
  const own = [...c.targets.values()];
  const hashes = new Set(own.map((t) => t.hash).filter((h) => h !== ''));
  return [...own, ...[...hashes].flatMap((h) => probe.laterCopies?.(h, c.sizeBytes) ?? [])];
}

/** FAT stores modification times with a 2 s granularity. */
const MTIME_TOLERANCE_MS = 2000;
/** Zone offsets are whole quarter hours, and no two are more than 26 h apart. */
const ZONE_STEP_MS = 15 * 60_000;
const ZONE_SPAN_MS = 26 * 3_600_000;

/**
 * Same modification time, allowing for the computer's time zone: cards store local time, so a file reads
 * differently once the zone changes (copied in one zone, checked in another).
 */
function sameMtime(a: number, b: number): boolean {
  const apart = Math.abs(a - b);
  const rest = apart % ZONE_STEP_MS;
  return apart <= ZONE_SPAN_MS && Math.min(rest, ZONE_STEP_MS - rest) <= MTIME_TOLERANCE_MS;
}

/**
 * Collects verified copies of a plan's items: files the planner found already present (by content) plus the
 * records the engine committed. `add` may be called again with the same records.
 */
export function copyCollector(plan: FrozenPlan) {
  const sources = new Map(plan.sources.map((s) => [s.sourceId, s]));
  const items = new Map(plan.items.map((i) => [i.itemId, i]));
  const disks = new Map(
    plan.destinations.map((d) => [
      d.destinationId,
      d.physicalDiskKey ?? `drive:${d.destinationId}`,
    ]),
  );
  const copies = new Map<string, ItemCopies>();
  const put = (itemId: string, destinationId: string, relPath: string, hash: string): void => {
    const item = items.get(itemId);
    if (item === undefined) return;
    let c = copies.get(itemId);
    if (c === undefined) {
      const source = sources.get(item.sourceId);
      c = {
        sourceId: item.sourceId,
        cardId: source?.cardId ?? null,
        generation: source?.generation ?? null,
        relPath: item.relPath,
        sizeBytes: item.sizeBytes,
        mtimeMs: item.mtimeMs,
        targets: new Map(),
      };
      copies.set(itemId, c);
    }
    c.targets.set(destinationId, {
      driveId: destinationId,
      diskAtCopy: disks.get(destinationId) ?? `drive:${destinationId}`,
      relPath,
      hash,
    });
  };
  for (const item of plan.items) {
    if (item.action !== 'already-present') continue;
    for (const t of item.targets) put(item.itemId, t.destinationId, t.relPath, item.hash ?? '');
  }
  return {
    copies,
    add(records: readonly VerifiedRecord[]): void {
      for (const r of records) put(r.itemId, r.destinationId, r.relPath, r.xxh128);
    },
  };
}

const fileKey = (relPath: string): string => relPath.normalize('NFC').toLowerCase();

const disksOf = (targets: readonly VerifiedTarget[], probe: DriveProbe): number =>
  new Set(targets.map((t) => probe.diskOf(t))).size;

/** Targets recorded for each file of one card generation, over all jobs. */
function index(
  cardId: string,
  generation: number | null,
  runs: readonly CopyRun[],
  probe: DriveProbe,
) {
  const byPath = new Map<string, ItemCopies[]>();
  for (const run of runs) {
    for (const c of run.copies.values()) {
      if (c.cardId !== cardId || (generation !== null && c.generation !== generation)) continue;
      const k = fileKey(c.relPath);
      byPath.set(k, [...(byPath.get(k) ?? []), c]);
    }
  }
  return (f: CardFile): VerifiedTarget[] =>
    (byPath.get(fileKey(f.relPath)) ?? [])
      .filter((c) => c.sizeBytes === f.sizeBytes && sameMtime(c.mtimeMs, f.mtimeMs))
      .flatMap((c) => allCopies(c, probe));
}

/**
 * G7: "safe to format" only when every media file the card holds now is verified on `requiredCopies`
 * distinct physical drives, and those copies can still be seen. `files: null` means the card has not been
 * read, so the answer is what the records say and never "safe to format".
 */
export function cardHealthOf(
  card: { cardId: string; generation: number | null; files: readonly CardFile[] | null },
  runs: readonly CopyRun[],
  requiredCopies: number,
  probe: DriveProbe,
): CardHealth {
  const targetsOf = index(card.cardId, card.generation, runs, probe);
  const files =
    card.files ??
    runs.flatMap((r) =>
      [...r.copies.values()].filter(
        (c) =>
          c.cardId === card.cardId &&
          (card.generation === null || c.generation === card.generation),
      ),
    );
  const perFile = files.map((f) => ({ file: f, targets: targetsOf(f) }));
  const recorded = perFile.reduce((n, p) => Math.min(n, disksOf(p.targets, probe)), Infinity);
  if (perFile.length === 0 || recorded === 0) {
    const latest = runs
      .filter((r) => r.cardIds.has(card.cardId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1);
    return latest?.failed === true ? 'errors' : 'incomplete';
  }
  if (recorded < requiredCopies) return 'single-copy';
  if (card.files === null) return 'incomplete';
  let seen = Infinity;
  for (const p of perFile) {
    const there = p.targets.filter((t) => probe.stillThere(t, p.file.sizeBytes));
    seen = Math.min(seen, disksOf(there, probe));
    if (seen === 0) return 'incomplete';
  }
  return seen >= requiredCopies ? 'safe-to-format' : 'single-copy';
}

/** Source files recorded on fewer than `requiredCopies` physical drives, over all jobs. */
export function singleCopyOf(
  runs: readonly CopyRun[],
  requiredCopies: number,
  probe: DriveProbe,
): { files: number; bytes: number; cards: Map<string, number> } {
  const byFile = new Map<
    string,
    { cardId: string | null; bytes: number; targets: VerifiedTarget[] }
  >();
  for (const run of runs) {
    for (const c of run.copies.values()) {
      const owner = c.cardId === null ? `source:${c.sourceId}` : `card:${c.cardId}`;
      const k = [owner, c.generation ?? 0, fileKey(c.relPath), c.sizeBytes].join('\u0000');
      const e = byFile.get(k) ?? { cardId: c.cardId, bytes: c.sizeBytes, targets: [] };
      e.targets.push(...allCopies(c, probe));
      byFile.set(k, e);
    }
  }
  const cards = new Map<string, number>();
  let files = 0;
  let bytes = 0;
  for (const e of byFile.values()) {
    const disks = disksOf(e.targets, probe);
    if (disks === 0 || disks >= requiredCopies) continue;
    files += 1;
    bytes += e.bytes;
    if (e.cardId !== null) cards.set(e.cardId, (cards.get(e.cardId) ?? 0) + 1);
  }
  return { files, bytes, cards };
}
