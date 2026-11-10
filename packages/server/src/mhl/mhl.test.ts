/* eslint-disable @typescript-eslint/no-non-null-assertion -- test assertions on known-present values */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDitError } from '../errors/index.js';
import { c4id, readHistory, writeGeneration, type MhlEntry, type WriteGuard } from './index.js';

const ABC = '06b05ab6733a618578af5f94892f3950';
const HELLO = 'eefac9d87100cd1336b2e733a5484425';
const creator = { tool: 'DIT Ingest', version: '0.1.0', hostname: 'dit-host.local' };
const allow: WriteGuard = { assertWritable: () => undefined };

let tmp: string;
let root: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-mhl-'));
  root = nodePath.join(tmp, 'Trip - Brasov');
  await fs.mkdir(root);
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function put(rel: string, content: string): Promise<void> {
  const p = nodePath.join(root, rel);
  await fs.mkdir(nodePath.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
}
const entry = (relPath: string, xxh128: string, o: Partial<MhlEntry> = {}): MhlEntry => ({
  relPath,
  sizeBytes: 3,
  mtimeUtc: '2026-11-02T12:30:12.000Z',
  xxh128,
  action: 'original',
  hashDateUtc: '2026-11-02T14:05:13.412Z',
  ...o,
});
const write = (
  entries: MhlEntry[],
  nowUtc: string,
  extra: { process?: 'transfer' | 'in-place'; ignore?: string[]; guard?: WriteGuard } = {},
) =>
  writeGeneration({
    projectRoot: root,
    entries,
    creator,
    process: extra.process ?? 'transfer',
    ignore: extra.ignore ?? ['._*'],
    nowUtc,
    guard: extra.guard ?? allow,
  });

describe('c4id', () => {
  it('matches the reference test vector', () => {
    expect(c4id(Buffer.from('media-hash-list'))).toBe(
      'c456LycWwpMMS7VDZEKvYv2L1uJS6s4qAFnaJdnQiy5JVbBFZMA8aLDS6SPaJjLqxXH4qZdnbuktopMt9frtC2qL1R',
    );
  });
});

describe('writeGeneration', () => {
  it('writes the canonical manifest structure and chain', async () => {
    await put('Clips/A001C001.mov', 'abc');
    const r = await write([entry('Clips/A001C001.mov', ABC)], '2026-11-02T14:05:11.900Z');
    expect(r.fileName).toBe('0001_Trip - Brasov_2026-11-02_140511Z.mhl');
    const xml = await fs.readFile(r.manifestPath, 'utf8');
    expect(xml).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">
  <creatorinfo>
    <creationdate>2026-11-02T14:05:11.900Z</creationdate>
    <hostname>dit-host.local</hostname>
    <tool version="0.1.0">DIT Ingest</tool>
  </creatorinfo>
  <processinfo>
    <process>transfer</process>
    <ignore>
      <pattern>.DS_Store</pattern>
      <pattern>ascmhl</pattern>
      <pattern>ascmhl/</pattern>
      <pattern>_DIT</pattern>
      <pattern>._*</pattern>
    </ignore>
  </processinfo>
  <hashes>
    <hash>
      <path size="3" lastmodificationdate="2026-11-02T12:30:12.000Z">Clips/A001C001.mov</path>
      <xxh128 action="original" hashdate="2026-11-02T14:05:13.412Z">${ABC}</xxh128>
    </hash>
  </hashes>
</hashlist>
`);
    const chain = await fs.readFile(r.chainPath, 'utf8');
    expect(chain).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">
  <hashlist sequencenr="1">
    <path>${r.fileName}</path>
    <c4>${c4id(Buffer.from(xml))}</c4>
  </hashlist>
</ascmhldirectory>
`);
    expect(r.c4).toBe(c4id(Buffer.from(xml)));
    expect((await fs.readdir(nodePath.join(root, 'ascmhl'))).sort()).toEqual([
      r.fileName,
      'ascmhl_chain.xml',
    ]);
  });

  it('appends generations without touching earlier files and tracks latest hashes + renames', async () => {
    await put('a.txt', 'abc');
    const g1 = await write([entry('a.txt', ABC)], '2026-11-02T14:00:00Z');
    const before = await fs.readFile(g1.manifestPath);
    await put('b & c (1).txt', 'hello world\n');
    const g2 = await write(
      [entry('b & c (1).txt', HELLO, { sizeBytes: 12 })],
      '2026-11-03T09:12:33Z',
    );
    await fs.rename(nodePath.join(root, 'a.txt'), nodePath.join(root, 'a2.txt'));
    const g3 = await write(
      [entry('a2.txt', ABC, { action: 'verified', previousPath: 'a.txt' })],
      '2026-11-04T10:00:00Z',
      { process: 'in-place' },
    );
    expect([g1.sequenceNr, g2.sequenceNr, g3.sequenceNr]).toEqual([1, 2, 3]);
    expect(await fs.readFile(g1.manifestPath)).toEqual(before);

    const h = await readHistory(root);
    expect(h.chain).toEqual({ present: true, ok: true, problems: [] });
    expect(h.generations.map((g) => g.process)).toEqual(['transfer', 'transfer', 'in-place']);
    expect(h.generations[1]!.entries[0]).toMatchObject({
      path: 'b & c (1).txt',
      size: 12,
      xxh128: HELLO,
    });
    expect(h.generations[2]!.entries[0]!.previousPath).toBe('a.txt');
    expect(h.generations[2]!.ignore).toContain('._*');
    expect(h.nextSequenceNr).toBe(4);
    expect([...h.latestHashes()]).toEqual([
      ['b & c (1).txt', { xxh128: HELLO, action: 'original' }],
      ['a2.txt', { xxh128: ABC, action: 'verified' }],
    ]);
    // ignore list only grows: carried forward even when the caller passes none
    const g4 = await write([entry('a2.txt', ABC, { action: 'verified' })], '2026-11-05T10:00:00Z', {
      ignore: [],
    });
    const last = (await readHistory(root)).generations.at(-1)!;
    expect(last.fileName).toBe(g4.fileName);
    expect(last.ignore).toEqual(['.DS_Store', 'ascmhl', 'ascmhl/', '_DIT', '._*']);
  });

  it('detects a tampered manifest, a missing manifest and an unchained one', async () => {
    await put('a.txt', 'abc');
    const g1 = await write([entry('a.txt', ABC)], '2026-11-02T14:00:00Z');
    await fs.appendFile(g1.manifestPath, ' ');
    let h = await readHistory(root);
    expect(h.chain.ok).toBe(false);
    expect(h.chain.problems).toEqual([{ kind: 'c4-mismatch', fileName: g1.fileName }]);
    await expect(write([entry('a.txt', ABC)], '2026-11-03T00:00:00Z')).rejects.toMatchObject({
      code: 'HASH_MISMATCH',
    });
    await fs.rm(g1.manifestPath);
    h = await readHistory(root);
    expect(h.chain.problems[0]!.kind).toBe('missing-manifest');
    await fs.writeFile(
      nodePath.join(root, 'ascmhl', '0002_x_2026-11-03_000000Z.mhl'),
      '<hashlist/>',
    );
    h = await readHistory(root);
    expect(h.chain.problems.map((p) => p.kind)).toContain('unchained-manifest');
  });

  it('reads an empty project as an empty, ok history', async () => {
    const h = await readHistory(root);
    expect(h).toMatchObject({
      generations: [],
      nextSequenceNr: 1,
      chain: { present: false, ok: true },
    });
  });

  it('records the exact on-disk (NFD) form of a path with diacritics, including whitespace', async () => {
    const nfd = 'Ședința  ắ.txt'.normalize('NFD');
    await put(`Day 01/${nfd}`, 'abc');
    const onDisk = (await fs.readdir(nodePath.join(root, 'Day 01')))[0]!;
    // Caller passes NFC; the manifest must carry whatever readdir returns.
    const r = await write([entry(`Day 01/${nfd.normalize('NFC')}`, ABC)], '2026-11-02T14:00:00Z');
    const bytes = await fs.readFile(r.manifestPath, 'utf8');
    expect(bytes).toContain(`>Day 01/${onDisk}</path>`);
    const h = await readHistory(root);
    expect(h.generations[0]!.entries[0]!.path).toBe(`Day 01/${onDisk}`);
    expect(await fs.stat(nodePath.join(root, h.generations[0]!.entries[0]!.path))).toBeTruthy();
  });

  it('keeps NFC and NFD names distinct when both forms are what is on disk', async () => {
    await put('café.txt', 'abc'); // written NFC by the source literal
    const disk = (await fs.readdir(root)).find((n) => n.endsWith('.txt'))!;
    const r = await write([entry(disk, ABC)], '2026-11-02T14:00:00Z');
    expect((await readHistory(root)).generations[0]!.entries[0]!.path).toBe(disk);
    expect(r.sequenceNr).toBe(1);
  });

  it('calls the WriteGuard before any write and writes nothing when it throws', async () => {
    await put('a.txt', 'abc');
    const seen: string[] = [];
    const deny: WriteGuard = {
      assertWritable(p) {
        seen.push(p);
        throw new Error('forbidden');
      },
    };
    await expect(
      write([entry('a.txt', ABC)], '2026-11-02T14:00:00Z', { guard: deny }),
    ).rejects.toThrow('forbidden');
    expect(seen[0]).toBe(nodePath.join(root, 'ascmhl'));
    await expect(fs.access(nodePath.join(root, 'ascmhl'))).rejects.toThrow();
    const guardPaths: string[] = [];
    await write([entry('a.txt', ABC)], '2026-11-02T14:00:00Z', {
      guard: { assertWritable: (p) => void guardPaths.push(p) },
    });
    expect(guardPaths.some((p) => p.endsWith('ascmhl_chain.xml'))).toBe(true);
    expect(guardPaths.some((p) => p.endsWith('.mhl'))).toBe(true);
  });

  it('rejects invalid input with typed errors and leaves no temp files', async () => {
    await put('a.txt', 'abc');
    const bad = async (e: MhlEntry[]) => {
      const err = await write(e, '2026-11-02T14:00:00Z').catch((x: unknown) => x);
      expect(isDitError(err)).toBe(true);
      return (err as { code: string }).code;
    };
    expect(await bad([])).toBe('INVALID_INPUT');
    expect(await bad([entry('a.txt', ABC.toUpperCase())])).toBe('INVALID_INPUT');
    expect(await bad([entry('./a.txt', ABC)])).toBe('INVALID_INPUT');
    expect(await bad([entry('/a.txt', ABC)])).toBe('INVALID_INPUT');
    expect(await bad([entry('a.txt', ABC), entry('a.txt', ABC)])).toBe('INVALID_INPUT');
    expect(await bad([entry('ascmhl/x.mhl', ABC)])).toBe('INVALID_INPUT');
    expect(await bad([entry('_DIT/p.json', ABC)])).toBe('INVALID_INPUT');
    expect(await bad([entry('missing.txt', ABC)])).toBe('NOT_FOUND');
    await expect(fs.access(nodePath.join(root, 'ascmhl'))).rejects.toThrow();
  });
});

const venvBin = process.env.DIT_ASCMHL;
describe.runIf(venvBin)('official ascmhl interop (DIT_ASCMHL=<venv bin dir>)', () => {
  const run = (tool: string, ...args: string[]) => {
    const r = spawnSync(nodePath.join(venvBin!, tool), args, { encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };

  it('verifies a multi-generation history and can be continued by ascmhl create', async () => {
    await put('Clips/A001C001.mov', 'abc');
    await put('Sidecar ă.txt', 'hello world\n');
    await write(
      [entry('Clips/A001C001.mov', ABC), entry('Sidecar ă.txt', HELLO, { sizeBytes: 12 })],
      '2026-11-02T14:00:00Z',
    );
    await put('B.txt', 'abc');
    await write([entry('B.txt', ABC)], '2026-11-03T14:00:00Z');
    await fs.rename(nodePath.join(root, 'B.txt'), nodePath.join(root, 'B2.txt'));
    await write(
      [entry('B2.txt', ABC, { action: 'verified', previousPath: 'B.txt' })],
      '2026-11-04T14:00:00Z',
      { process: 'in-place' },
    );
    const v = run('ascmhl-debug', 'verify', '-v', root);
    expect(v.code, v.out).toBe(0);
    expect(run('ascmhl', 'info', root).code).toBe(0);
    const copy = nodePath.join(tmp, 'copy');
    await fs.cp(root, copy, { recursive: true });
    const c = run('ascmhl', 'create', copy);
    expect(c.code, c.out).toBe(0);
    expect(run('ascmhl-debug', 'verify', copy).code).toBe(0);
    // tamper: media byte flip -> 11
    await fs.writeFile(nodePath.join(root, 'Clips/A001C001.mov'), 'abd');
    expect(run('ascmhl-debug', 'verify', root).code).toBe(11);
  });
});
