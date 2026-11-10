import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDitError } from '../errors/index.js';
import { scanSource } from './scanner.js';

// Any write-capable or file-opening fs call made while `guard.armed` fails the test (G1).
const guard = vi.hoisted(() => ({ armed: false, calls: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const forbidden = [
    'open',
    'writeFile',
    'appendFile',
    'mkdir',
    'rm',
    'rmdir',
    'unlink',
    'rename',
    'utimes',
    'lutimes',
    'truncate',
    'chmod',
    'copyFile',
    'symlink',
    'readFile',
  ] as const;
  const wrapped: Record<string, unknown> = {};
  for (const name of forbidden) {
    const fn = actual[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      if (guard.armed) guard.calls.push(name);
      return fn(...args);
    };
  }
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

let root: string;

async function put(rel: string, content = 'x'): Promise<string> {
  const abs = nodePath.join(root, ...rel.split('/'));
  await fs.mkdir(nodePath.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
  return abs;
}

async function scan(dir = root, signal?: AbortSignal) {
  guard.armed = true;
  try {
    return await scanSource(dir, signal ? { signal } : {});
  } finally {
    guard.armed = false;
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-scan-'));
  guard.calls = [];
});

afterEach(async () => {
  await fs.chmod(nodePath.join(root, 'LOCKED'), 0o755).catch(() => undefined);
  await fs.rm(root, { recursive: true, force: true });
});

describe('scanSource', () => {
  it('lists regular files recursively with NFC "/" relPaths, lowercase ext and stat data', async () => {
    const abs = await put('DCIM/100MSDCF/DSC00001.ARW', 'abcd');
    await put('README');
    await fs.utimes(abs, new Date(1_700_000_000_000), new Date(1_700_000_001_000));

    const r = await scan();
    expect(r.entries.map((e) => e.relPath)).toEqual(['DCIM/100MSDCF/DSC00001.ARW', 'README']);
    const [arw, readme] = r.entries;
    expect(arw).toMatchObject({
      absPath: abs,
      name: 'DSC00001.ARW',
      ext: 'arw',
      sizeBytes: 4,
      mtimeMs: 1_700_000_001_000,
    });
    expect(typeof arw?.birthtimeMs).toBe('number');
    expect(readme?.ext).toBe('');
    expect(r.skippedOs).toEqual([]);
    expect(r.errors).toEqual([]);
  });

  it('normalizes names to NFC in relPath/name but keeps the on-disk absPath', async () => {
    const nfd = 'Café.JPG';
    await put(`Fotos/${nfd}`);
    const r = await scan();
    const e = r.entries[0];
    expect(e?.relPath).toBe('Fotos/Café.JPG');
    expect(e?.name).toBe('Café.JPG');
    await expect(fs.lstat(e?.absPath ?? '')).resolves.toBeDefined();
  });

  it('skips and records OS directories at any depth without descending', async () => {
    for (const d of [
      '.Spotlight-V100',
      '.fseventsd',
      'System Volume Information',
      '.Trashes',
      '$RECYCLE.BIN',
    ]) {
      await put(`${d}/store.db`);
    }
    await put('DCIM/.Trashes/501/old.JPG');
    await put('DCIM/A.JPG');
    const r = await scan();
    expect(r.entries.map((e) => e.relPath)).toEqual(['DCIM/A.JPG']);
    expect(r.skippedOs).toEqual(
      [
        '$RECYCLE.BIN',
        '.Spotlight-V100',
        '.Trashes',
        '.fseventsd',
        'DCIM/.Trashes',
        'System Volume Information',
      ].sort(),
    );
  });

  it.skipIf(process.platform === 'win32')('does not follow symlinks and reports them', async () => {
    const outside = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-scan-outside-'));
    try {
      await fs.writeFile(nodePath.join(outside, 'secret.JPG'), 'x');
      await put('DCIM/A.JPG');
      await fs.symlink(outside, nodePath.join(root, 'linkdir'));
      await fs.symlink(nodePath.join(root, 'DCIM/A.JPG'), nodePath.join(root, 'link.JPG'));
      const r = await scan();
      expect(r.entries.map((e) => e.relPath)).toEqual(['DCIM/A.JPG']);
      expect(r.errors.map((e) => [e.relPath, e.code])).toEqual([
        ['link.JPG', 'symlink-skipped'],
        ['linkdir', 'symlink-skipped'],
      ]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports an unreadable directory and keeps scanning the rest',
    async () => {
      await put('LOCKED/A.JPG');
      await put('OK/B.JPG');
      await fs.chmod(nodePath.join(root, 'LOCKED'), 0o000);
      const r = await scan();
      expect(r.entries.map((e) => e.relPath)).toEqual(['OK/B.JPG']);
      expect(r.errors).toMatchObject([
        { relPath: 'LOCKED', code: 'dir-unreadable', errno: 'EACCES' },
      ]);
    },
  );

  it('is read-only: no file is opened or written and the tree is unchanged', async () => {
    await put('DCIM/100MSDCF/DSC00001.ARW', 'raw');
    await put('PRIVATE/M4ROOT/CLIP/C0001.MP4', 'mp4');
    const snapshot = async () => {
      const out: string[] = [];
      for (const rel of [
        'DCIM/100MSDCF/DSC00001.ARW',
        'PRIVATE/M4ROOT/CLIP/C0001.MP4',
        'DCIM',
        'PRIVATE/M4ROOT/CLIP',
      ]) {
        const st = await fs.lstat(nodePath.join(root, ...rel.split('/')));
        out.push(`${rel} ${String(st.size)} ${String(st.mtimeMs)} ${String(st.ctimeMs)}`);
      }
      out.push(...(await fs.readdir(root, { recursive: true })).sort());
      return out;
    };
    const before = await snapshot();
    await scan();
    expect(guard.calls).toEqual([]);
    expect(await snapshot()).toEqual(before);

    // The guard itself works: an armed open is recorded.
    guard.armed = true;
    await (await fs.open(nodePath.join(root, 'DCIM/100MSDCF/DSC00001.ARW'), 'r')).close();
    guard.armed = false;
    expect(guard.calls).toEqual(['open']);
  });

  it('detects two on-disk names that collide after NFC normalization (when the FS allows it)', async () => {
    await put('Café.JPG');
    await put('Café.JPG');
    const onDisk = await fs.readdir(root);
    const r = await scan();
    if (onDisk.length === 2) {
      expect(r.entries).toHaveLength(2);
      expect(r.errors).toMatchObject([{ relPath: 'Café.JPG', code: 'normalization-collision' }]);
    } else {
      expect(r.entries).toHaveLength(1); // normalization-insensitive FS (APFS): only one file exists
      expect(r.errors).toEqual([]);
    }
  });

  it('throws typed errors for a missing root or a root that is a file', async () => {
    await expect(scan(nodePath.join(root, 'nope'))).rejects.toSatisfy((e) =>
      isDitError(e, 'NOT_FOUND'),
    );
    const file = await put('file.JPG');
    await expect(scan(file)).rejects.toSatisfy((e) => isDitError(e, 'INVALID_INPUT'));
  });

  it('honours an abort signal', async () => {
    await put('A.JPG');
    const ac = new AbortController();
    ac.abort();
    await expect(scan(root, ac.signal)).rejects.toThrow();
  });
});
