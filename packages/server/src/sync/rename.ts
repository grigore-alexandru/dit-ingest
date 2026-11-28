import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { ApprovalToken, DriveId, FileHash, WriteGuard } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError, isDitError } from '../errors/index.js';
import { readHistory, type MhlCreator } from '../mhl/index.js';
import { foldKey } from '../naming/index.js';
import type { NativeOs } from '../platform/ffi/index.js';
import type { DriveRegistry } from '../registry/index.js';
import { expectedFromHistory } from '../verify/manifest.js';
import { listVerifiedCopies } from '../verify/registry-view.js';
import { PROJECT_TREE_IGNORE, matchAny } from '../verify/walk.js';
import { assertApproved, contentHash, type Approvable } from './approval.js';
import { moveNoReplace, nameTaken } from './fs-ops.js';
import { appendProjectGeneration, recordMove, type FinalFile } from './records.js';

export interface RenameItem {
  /** Path relative to the project folder. */
  from: string;
  to: string;
}

export interface RenameProposal {
  proposalId: string;
  proposalHash: string;
  renames: RenameItem[];
}

export const RENAME_ACTION = 'rename';

export const renameApprovable = (p: RenameProposal): Approvable => ({
  proposalId: p.proposalId,
  proposalHash: p.proposalHash,
  content: p.renames,
  actionIds: [RENAME_ACTION],
});

const bad = (message: string, details: Record<string, unknown>): DitError =>
  new DitError('INVALID_INPUT', message, details);

function checkRelative(rel: string): void {
  const segs = rel.split('/');
  if (
    rel === '' ||
    rel.startsWith('/') ||
    segs.some((s) => s === '' || s === '.' || s === '..') ||
    segs[0] === '_DIT' ||
    segs[0] === 'ascmhl' ||
    segs.some((s) => matchAny(s, [...PROJECT_TREE_IGNORE]) !== null)
  )
    throw bad('Not a plain project-relative path', { path: rel });
}

/** Where hashes may also come from: files adopted into the project have registry rows but no MHL entry. */
export interface RegistryHashSource {
  registry: DriveRegistry;
  driveId: DriveId;
  projectRelPath: string;
}

/** Recorded hash per project-relative path (folded): the MHL history first, the verified registry rows after. */
async function recordedHashes(
  projectRoot: string,
  source: RegistryHashSource | undefined,
): Promise<Map<string, FileHash>> {
  const history = await readHistory(projectRoot);
  if (!history.chain.ok)
    throw new DitError('INVALID_INPUT', 'The MHL chain of this project is broken', {
      problems: history.chain.problems,
    });
  const out = new Map<string, FileHash>();
  if (source !== undefined) {
    const prefixLen = source.projectRelPath.length + 1;
    for (const c of listVerifiedCopies(source.registry, source.driveId, source.projectRelPath))
      out.set(foldKey(c.relPath.slice(prefixLen)), c.hash);
  }
  for (const [k, v] of expectedFromHistory(history)) if (v.hash !== null) out.set(k, v.hash);
  return out;
}

/**
 * Validates a set of renames against the project on disk and its MHL history and returns a proposal bound to
 * their exact content. Nothing is touched. Every source must be an existing file with a recorded hash, every
 * target must be free (case-insensitively) and unique, and both must stay inside the project folder.
 */
export async function proposeRename(input: {
  projectRoot: string;
  renames: readonly RenameItem[];
  registry?: RegistryHashSource;
}): Promise<RenameProposal> {
  if (input.renames.length === 0) throw bad('No renames given', {});
  const known = await recordedHashes(input.projectRoot, input.registry);
  const targets = new Set<string>();
  const sources = new Set<string>();
  for (const r of input.renames) {
    checkRelative(r.from);
    checkRelative(r.to);
    if (foldKey(r.from) === foldKey(r.to)) throw bad('Source and target are the same', { ...r });
    if (targets.has(foldKey(r.to))) throw bad('Two files would get the same name', { ...r });
    if (sources.has(foldKey(r.from))) throw bad('A file is renamed twice', { ...r });
    targets.add(foldKey(r.to));
    sources.add(foldKey(r.from));
    const st = await fs.lstat(nodePath.join(input.projectRoot, r.from)).catch(() => null);
    if (!st?.isFile()) throw new DitError('NOT_FOUND', 'Source file not found', { from: r.from });
    if (!known.has(foldKey(r.from)))
      throw bad('The file has no hash on record (ingest or verify it first)', { from: r.from });
    if (await nameTaken(nodePath.join(input.projectRoot, r.to)))
      throw new DitError('NAME_COLLISION', 'Target name already exists', { to: r.to });
  }
  const renames = input.renames.map((r) => ({ from: r.from, to: r.to }));
  const proposalId = randomUUID();
  return { proposalId, proposalHash: contentHash(proposalId, renames), renames };
}

export interface RenameDeps {
  projectRoot: string;
  /** Project folder relative to the drive root (registry paths are drive-relative). */
  projectRelPath: string;
  driveId: DriveId;
  registry: DriveRegistry | null;
  guard: WriteGuard;
  clock: Clock;
  creator: MhlCreator;
  nativeOs?: NativeOs;
}

export interface RenameResult {
  done: RenameItem[];
  failed: { item: RenameItem; code: string; message: string }[];
  /** Name of the ASC MHL generation that records the renames; null when nothing was renamed. */
  mhlGeneration: string | null;
}

/**
 * Executes an approved rename proposal: same-volume, no-replace moves; the registry rows follow the files;
 * one MHL generation records each move as `verified` + `previousPath` (hashes are the recorded ones; run a
 * cold verify to re-read the bytes). Stops at the first failure and still records what was done.
 */
export async function executeRename(
  proposal: RenameProposal,
  token: ApprovalToken | null | undefined,
  deps: RenameDeps,
): Promise<RenameResult> {
  assertApproved(renameApprovable(proposal), token);
  // The proposal is re-validated: the project may have changed since it was shown.
  const source =
    deps.registry === null
      ? undefined
      : { registry: deps.registry, driveId: deps.driveId, projectRelPath: deps.projectRelPath };
  await proposeRename({
    projectRoot: deps.projectRoot,
    renames: proposal.renames,
    ...(source === undefined ? {} : { registry: source }),
  });
  const known = await recordedHashes(deps.projectRoot, source);
  const done: RenameItem[] = [];
  const files: FinalFile[] = [];
  const failed: RenameResult['failed'] = [];
  for (const item of proposal.renames) {
    const hash = known.get(foldKey(item.from));
    if (hash === undefined) continue; // guarded by the re-validation above
    try {
      await moveNoReplace(
        nodePath.join(deps.projectRoot, item.from),
        nodePath.join(deps.projectRoot, item.to),
        deps.guard,
        deps.nativeOs,
      );
      recordMove(
        deps.registry,
        deps.driveId,
        `${deps.projectRelPath}/${item.from}`,
        `${deps.projectRelPath}/${item.to}`,
      );
      const st = await fs.stat(nodePath.join(deps.projectRoot, item.to));
      files.push({ relPath: item.to, sizeBytes: st.size, mtimeMs: st.mtimeMs, hash });
      done.push(item);
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      failed.push({
        item,
        code: isDitError(e) ? e.code : 'INTERNAL',
        message: e.message,
      });
      break;
    }
  }
  const gen =
    files.length === 0
      ? null
      : await appendProjectGeneration({
          projectRoot: deps.projectRoot,
          files,
          received: false,
          creator: deps.creator,
          guard: deps.guard,
          clock: deps.clock,
        });
  return { done, failed, mhlGeneration: gen?.fileName ?? null };
}
