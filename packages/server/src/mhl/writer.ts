import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { DitError } from '../errors/index.js';
import { c4id } from './c4.js';
import { readHistory } from './reader.js';
import {
  ASCMHL_DIR,
  CHAIN_FILE,
  DEFAULT_IGNORE,
  type WriteGenerationInput,
  type WriteGenerationResult,
} from './types.js';
import { assertXmlSafe, buildChainXml, buildManifestXml, isoUtc, parseChainXml } from './xml.js';

const HEX32 = /^[0-9a-f]{32}$/;

function assertRelPath(p: string, what: string): void {
  const bad =
    p === '' ||
    p.startsWith('/') ||
    p.includes('\\') ||
    p.split('/').some((s) => s === '' || s === '.' || s === '..');
  if (bad) throw new DitError('INVALID_INPUT', `${what} is not a clean relative path`, { path: p });
  assertXmlSafe(p, what);
}

/** Resolves each segment to the exact name `readdir` returns (matching NFC/NFD-insensitively). */
async function resolveOnDisk(
  root: string,
  relPath: string,
  cache: Map<string, string[]>,
): Promise<string> {
  const out: string[] = [];
  let dir = root;
  for (const seg of relPath.split('/')) {
    let names = cache.get(dir);
    if (!names) {
      try {
        names = await fs.readdir(dir);
      } catch (e) {
        throw new DitError(
          'NOT_FOUND',
          `Cannot read directory for manifest path ${relPath}`,
          { dir },
          { cause: e },
        );
      }
      cache.set(dir, names);
    }
    const found =
      names.find((n) => n === seg) ??
      names.find((n) => n.normalize('NFC') === seg.normalize('NFC'));
    if (found === undefined) {
      throw new DitError('NOT_FOUND', `File not found on disk for manifest path ${relPath}`, {
        path: relPath,
      });
    }
    out.push(found);
    dir = nodePath.join(dir, found);
  }
  return out.join('/');
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const fh = await fs.open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems (Windows); best effort.
  }
}

async function writeFileDurable(tmp: string, data: string): Promise<void> {
  const fh = await fs.open(tmp, 'wx');
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Appends one generation to `<projectRoot>/ascmhl`. Never modifies an existing generation file. */
export async function writeGeneration(input: WriteGenerationInput): Promise<WriteGenerationResult> {
  const { projectRoot, entries, guard } = input;
  if (entries.length === 0) {
    throw new DitError(
      'INVALID_INPUT',
      'A generation needs at least one entry (an empty <hashes> is invalid)',
    );
  }
  const now = new Date(isoUtc(input.nowUtc, 'nowUtc'));
  assertXmlSafe(input.creator.hostname, 'hostname');
  assertXmlSafe(input.creator.tool, 'tool');
  assertXmlSafe(input.creator.version, 'tool version');
  if (input.comment !== undefined) assertXmlSafe(input.comment, 'comment');

  const history = await readHistory(projectRoot);
  if (!history.chain.ok) {
    const p = history.chain.problems[0] ?? { kind: 'sequence-gap', fileName: '' };
    throw new DitError(
      p.kind === 'c4-mismatch'
        ? 'HASH_MISMATCH'
        : p.kind === 'missing-manifest'
          ? 'NOT_FOUND'
          : 'INVALID_INPUT',
      `ASC MHL chain is not consistent (${p.kind}: ${p.fileName}); refusing to append`,
      { problems: history.chain.problems },
    );
  }

  const ignore = [
    ...new Set([...DEFAULT_IGNORE, ...(history.generations.at(-1)?.ignore ?? []), ...input.ignore]),
  ];
  for (const p of ignore) assertXmlSafe(p, 'ignore pattern');

  const seen = new Set<string>();
  const cache = new Map<string, string[]>();
  const resolved = [];
  for (const e of entries) {
    assertRelPath(e.relPath, 'relPath');
    if (e.previousPath !== undefined) assertRelPath(e.previousPath, 'previousPath');
    if (!HEX32.test(e.xxh128)) {
      throw new DitError('INVALID_INPUT', 'xxh128 must be 32 lowercase hex characters', {
        path: e.relPath,
      });
    }
    if (!Number.isSafeInteger(e.sizeBytes) || e.sizeBytes < 0) {
      throw new DitError('INVALID_INPUT', 'sizeBytes must be a non-negative integer', {
        path: e.relPath,
      });
    }
    if (e.relPath.split('/').some((s) => ignore.includes(s))) {
      throw new DitError('INVALID_INPUT', 'Ignored paths must not be recorded in a manifest', {
        path: e.relPath,
      });
    }
    const path = await resolveOnDisk(projectRoot, e.relPath, cache);
    if (seen.has(path)) {
      throw new DitError('INVALID_INPUT', 'Duplicate path in one manifest', { path });
    }
    seen.add(path);
    resolved.push({
      path,
      size: e.sizeBytes,
      mtime: isoUtc(e.mtimeUtc, 'mtimeUtc'),
      xxh128: e.xxh128,
      action: e.action,
      hashDate: isoUtc(e.hashDateUtc, 'hashDateUtc'),
      ...(e.previousPath !== undefined ? { previousPath: e.previousPath } : {}),
    });
  }

  const seq = history.nextSequenceNr;
  const stamp = now
    .toISOString()
    .replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2}).*$/, '$1_$2$3$4Z');
  const fileName = `${String(seq).padStart(4, '0')}_${nodePath.basename(projectRoot)}_${stamp}.mhl`;
  const dir = nodePath.join(projectRoot, ASCMHL_DIR);
  const manifestPath = nodePath.join(dir, fileName);
  const chainPath = nodePath.join(dir, CHAIN_FILE);
  const tmpManifest = nodePath.join(dir, `.~${String(seq).padStart(4, '0')}.tmp`);
  const tmpChain = nodePath.join(dir, '.~chain.tmp');

  const xml = buildManifestXml({
    creationDate: now.toISOString(),
    creator: input.creator,
    ...(input.comment ? { comment: input.comment } : {}),
    process: input.process,
    ignore,
    entries: resolved,
  });
  const c4 = c4id(Buffer.from(xml, 'utf8'));

  for (const p of [dir, tmpManifest, manifestPath, tmpChain, chainPath]) guard.assertWritable(p);

  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.rm(tmpManifest, { force: true });
    await fs.rm(tmpChain, { force: true });
    await fs.access(manifestPath).then(
      () => {
        throw new DitError(
          'NAME_COLLISION',
          'Generation file already exists; refusing to overwrite',
          {
            path: manifestPath,
          },
        );
      },
      (e: unknown) => {
        if (e instanceof DitError) throw e;
      },
    );
    await writeFileDurable(tmpManifest, xml);
    await fs.rename(tmpManifest, manifestPath);
    await fsyncDir(dir);

    const oldChain = await readOldChain(chainPath);
    const items = [...oldChain, { sequenceNr: seq, fileName, c4 }];
    await writeFileDurable(tmpChain, buildChainXml(items));
    await fs.rename(tmpChain, chainPath);
    await fsyncDir(dir);
  } catch (e) {
    await fs.rm(tmpManifest, { force: true });
    await fs.rm(tmpChain, { force: true });
    throw e;
  }
  return { sequenceNr: seq, fileName, manifestPath, chainPath, c4 };
}

async function readOldChain(
  chainPath: string,
): Promise<{ sequenceNr: number; fileName: string; c4: string }[]> {
  try {
    return parseChainXml(await fs.readFile(chainPath, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
