import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Gate A, real card images (macOS): a 256 MB exFAT and a 256 MB FAT32 disk image with a DCIM tree are attached
 * (`-nobrowse`), detected by the device service as card sources, ingested by the app onto two temp folder
 * destinations, and must come out bit-identical (nothing written to a source, G1). Only the devices this test
 * attached are ever detached, after `diskutil` / `hdiutil` confirm they are our disk images (G11).
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CLI = nodePath.join(REPO, 'packages/cli/dist/index.js');
const HASH_MODULE = nodePath.join(REPO, 'packages/server/dist/hash/index.js');
const SAMPLES = '/Users/alexandru_grigore/Documents/Coding/dit-ingest/fixtures/samples'; // READ-ONLY (G12)
let parsePlist: (xml: string) => unknown;

type Json = Record<string, unknown>;
type Hasher = (data: Uint8Array) => string;
interface Card {
  fs: 'ExFAT' | 'MS-DOS FAT32';
  label: string;
  image: string;
  dev: string | null;
  mount: string | null;
  hashBefore: string;
  media: string[];
}

let tmp = '';
let env: NodeJS.ProcessEnv = {};
let xxh128: Hasher;
const cards: Card[] = [];

function ok(...args: string[]): Json {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (r.status !== 0)
    throw new Error(`dit ${args.join(' ')} → exit ${String(r.status)}: ${r.stdout} ${r.stderr}`);
  return JSON.parse(r.stdout) as Json;
}

function plistOf(cmd: string, args: string[]): Json {
  return parsePlist(execFileSync(cmd, args, { encoding: 'utf8' })) as Json;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

function hashFile(path: string): string {
  return xxh128(fs.readFileSync(path));
}

function attach(card: Card): void {
  const out = plistOf('hdiutil', ['attach', '-nobrowse', '-plist', card.image]) as {
    'system-entities': { 'dev-entry': string; 'mount-point'?: string }[];
  };
  const mounted = out['system-entities'].find((e) => e['mount-point'] !== undefined);
  if (mounted?.['mount-point'] === undefined) throw new Error(`no mount point for ${card.image}`);
  card.mount = mounted['mount-point'];
  card.dev = mounted['dev-entry'].replace(/s\d+$/, ''); // whole disk of the image
}

/** G11: detaches only a disk image this test attached, after the OS confirms what it is. */
function detach(card: Card): void {
  const dev = card.dev;
  if (dev === null) return;
  const info = plistOf('diskutil', ['info', '-plist', dev]);
  if (info.BusProtocol !== 'Disk Image')
    throw new Error(`${dev} is not a disk image (${String(info.BusProtocol)})`);
  const images = (plistOf('hdiutil', ['info', '-plist']).images ?? []) as {
    'image-path': string;
    'system-entities': { 'dev-entry': string }[];
  }[];
  const ours = images.find((i) => i['system-entities'].some((e) => e['dev-entry'] === dev));
  const imagePath = ours === undefined ? '' : fs.realpathSync(ours['image-path']);
  if (imagePath !== fs.realpathSync(card.image) || !imagePath.startsWith(tmp + nodePath.sep))
    throw new Error(`${dev} is not backed by this test's image (${imagePath})`);
  for (let i = 0; ; i++) {
    const r = spawnSync('hdiutil', ['detach', dev, ...(i >= 2 ? ['-force'] : [])], {
      encoding: 'utf8',
    });
    if (r.status === 0) break;
    if (i >= 4) throw new Error(`hdiutil detach ${dev} failed: ${r.stderr}`);
    execFileSync('sleep', ['1']);
  }
  card.dev = null;
  card.mount = null;
}

/** DCIM tree: real ARW copies (read from the samples, never written there), synthetic JPG/MP4 and junk. */
function populate(card: Card, samples: string[], seed: number): void {
  const root = card.mount ?? '';
  // Keep macOS itself from writing to the volume on later mounts (fsevents log, Spotlight).
  fs.mkdirSync(nodePath.join(root, '.fseventsd'), { recursive: true });
  fs.writeFileSync(nodePath.join(root, '.fseventsd', 'no_log'), '');
  fs.writeFileSync(nodePath.join(root, '.metadata_never_index'), '');
  const dcim = nodePath.join(root, 'DCIM', '100MSDCF');
  fs.mkdirSync(dcim, { recursive: true });
  const t = new Date('2026-08-08T18:00:00Z');
  const put = (name: string, data: Buffer, media: boolean): void => {
    const f = nodePath.join(dcim, name);
    fs.writeFileSync(f, data); // plain write: no extended attributes, no AppleDouble files
    fs.utimesSync(f, t, new Date(t.getTime() + card.media.length * 60_000));
    if (media) card.media.push(xxh128(data));
  };
  for (const s of samples) put(s, fs.readFileSync(nodePath.join(SAMPLES, s)), true);
  const soi = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00,
  ]);
  for (let i = 0; i < 2; i++)
    put(
      `DSC0${String(5000 + seed * 10 + i)}.JPG`,
      Buffer.concat([soi, randomBytes(200 * 1024), Buffer.from([0xff, 0xd9])]),
      true,
    );
  const ftyp = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex');
  put(
    `C${String(seed).padStart(4, '0')}.MP4`,
    Buffer.concat([ftyp, randomBytes(2 * 1024 * 1024)]),
    true,
  );
  put('._DSC09999.JPG', randomBytes(4096), false);
  fs.writeFileSync(nodePath.join(root, '.DS_Store'), randomBytes(6148));
}

beforeAll(async () => {
  if (process.platform !== 'darwin') return;
  const mod = (await import(pathToFileURL(HASH_MODULE).href)) as { xxh128Hex: Hasher };
  xxh128 = mod.xxh128Hex;
  const plistUrl = pathToFileURL(
    nodePath.join(REPO, 'packages/server/node_modules/plist/dist/index.js'),
  ).href;
  parsePlist = ((await import(plistUrl)) as { parse: (xml: string) => unknown }).parse;
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-cardimg-')));
  const data = nodePath.join(tmp, 'data');
  fs.mkdirSync(data);
  const port = await freePort();
  fs.writeFileSync(nodePath.join(data, 'config.json'), JSON.stringify({ server: { port } }));
  env = { ...process.env, DIT_DATA_DIR: data, DIT_PORT: String(port), DIT_NOTIFY: '0' };
  const samples = fs.existsSync(SAMPLES)
    ? fs
        .readdirSync(SAMPLES)
        .filter((n) => n.toUpperCase().endsWith('.ARW'))
        .sort()
        .slice(0, 6)
    : [];
  const suffix = randomBytes(2).toString('hex').toUpperCase();
  for (const [i, kind] of (['ExFAT', 'MS-DOS FAT32'] as const).entries()) {
    const label = `${kind === 'ExFAT' ? 'DITEX' : 'DITFAT'}${suffix}`;
    const image = nodePath.join(tmp, `${label}.dmg`);
    const args = [
      'create',
      '-size',
      '256m',
      '-fs',
      kind,
      '-volname',
      label,
      '-layout',
      'MBRSPUD',
      image,
    ];
    execFileSync('hdiutil', args, { stdio: 'ignore' });
    const card: Card = {
      fs: kind,
      label,
      image,
      dev: null,
      mount: null,
      hashBefore: '',
      media: [],
    };
    cards.push(card);
    attach(card);
    populate(card, samples.slice(i * 3, i * 3 + 3), i);
    detach(card);
    // One untouched mount cycle first: the FAT driver rewrites the FSInfo free-cluster hint on every
    // read-write mount, so the reference hash is taken from the state a mount/unmount leaves.
    attach(card);
    detach(card);
    card.hashBefore = hashFile(image);
    attach(card);
  }
  for (const n of ['SSD', 'HDD']) fs.mkdirSync(nodePath.join(tmp, n));
}, 180_000);

afterAll(() => {
  if (tmp === '') return;
  spawnSync(process.execPath, [CLI, 'server', 'stop'], { env, timeout: 30_000 });
  for (const c of cards) detach(c);
  fs.rmSync(tmp, { recursive: true, force: true });
}, 120_000);

describe.runIf(process.platform === 'darwin')(
  'gate A: exFAT + FAT32 card images → two destinations',
  () => {
    it('detects the images as cards, ingests them with closed accounting and leaves them bit-identical', () => {
      const status = ok('status') as {
        sources: {
          volume: { volumeKey: string; mountPath: string; kind: string };
          sourceKind: string;
        }[];
      };
      const keys = cards.map((c) => {
        const s = status.sources.find((x) => x.volume.mountPath === c.mount);
        expect(s, `${c.fs} image detected as a source`).toBeDefined();
        expect(s?.sourceKind).toBe('card');
        expect(['sd-card', 'disk-image']).toContain(s?.volume.kind);
        return s?.volume.volumeKey ?? '';
      });

      const scanned = ok('scan', ...keys.flatMap((k) => ['--source', k])).sources as {
        scan: { state: string };
      }[];
      expect(scanned.map((s) => s.scan.state)).toEqual(['scanned', 'scanned']);
      ok('dest', 'add', nodePath.join(tmp, 'SSD'), '--name', 'Gate A SSD');
      ok('dest', 'add', nodePath.join(tmp, 'HDD'), '--name', 'Gate A HDD');
      ok(
        'project',
        'create',
        '--name',
        'Card Images',
        '--start',
        '2026-08-01',
        '--zone',
        'America/Los_Angeles',
      );
      const plan = ok(
        'plan',
        '--project',
        'Card Images',
        ...keys.flatMap((k) => ['--source', k]),
        '--dest',
        'Gate A SSD',
        '--dest',
        'Gate A HDD',
      ) as {
        planId: string;
        planHash: string;
        approvable: boolean;
        blockers: unknown[];
        projectFolderName: string;
      };
      expect(plan.blockers).toEqual([]);
      ok('approve', plan.planId, '--hash', plan.planHash);
      const job = ok('run', plan.planId, '--wait') as { state: string; sessionId: string };
      expect(job.state).toBe('completed');

      // accounting closes per card; every media file copied
      const report = ok('report', job.sessionId) as {
        outcome: string;
        accounting: { cardTotal: number; copied: number; excluded: number; balanced: boolean }[];
      };
      expect(report.accounting).toHaveLength(2);
      for (const a of report.accounting) {
        expect(a.balanced).toBe(true);
        expect(a.copied).toBe(6);
        expect(a.excluded).toBeGreaterThanOrEqual(3); // AppleDouble, .DS_Store, Spotlight marker
      }

      const expected = new Set(cards.flatMap((c) => c.media));
      for (const d of ['SSD', 'HDD']) {
        const project = nodePath.join(tmp, d, plan.projectFolderName);
        const copies: string[] = [];
        const walk = (dir: string): void => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.name === '_DIT' || e.name === 'ascmhl') continue;
            if (e.isDirectory()) walk(nodePath.join(dir, e.name));
            else copies.push(nodePath.join(dir, e.name));
          }
        };
        walk(project);
        expect(copies).toHaveLength(expected.size);
        expect(new Set(copies.map(hashFile))).toEqual(expected);
      }

      // G1: the card images are bit-identical after a clean detach
      ok('server', 'stop');
      for (const c of cards) {
        detach(c);
        expect(hashFile(c.image), `${c.fs} image unchanged`).toBe(c.hashBefore);
      }
    }, 600_000);
  },
);
