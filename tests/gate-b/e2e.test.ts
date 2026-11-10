import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Gate B end-to-end: the real engine (auto-started by the real `dit` CLI) ingests a folder source onto two
 * folder destinations, verifies, reports. Everything lives in a temp dir that is removed afterwards.
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CLI = nodePath.join(REPO, 'packages/cli/dist/index.js');
const HASH_MODULE = nodePath.join(REPO, 'packages/server/dist/hash/index.js');
const SAMPLES = '/Users/alexandru_grigore/Documents/Coding/dit-ingest/fixtures/samples';
const N_FILES = 10;

type Json = Record<string, unknown>;
type Hasher = (data: Uint8Array) => string;

let tmp = '';
let env: NodeJS.ProcessEnv = {};
let xxh128: Hasher;
let usedSamples = false;

function dit(...args: string[]): { code: number; json: Json; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  const text = r.stdout.trim() === '' ? r.stderr : r.stdout;
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    json = { raw: text };
  }
  return { code: r.status ?? -1, json, stderr: r.stderr };
}

function ok(...args: string[]): Json {
  const r = dit(...args);
  if (r.code !== 0)
    throw new Error(
      `dit ${args.join(' ')} → exit ${String(r.code)}: ${JSON.stringify(r.json)} ${r.stderr}`,
    );
  return r.json;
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

/** relPath → { xxh128, size, mtimeMs } of every file under `root`. */
function snapshot(root: string): Map<string, { hash: string; size: number; mtimeMs: number }> {
  const out = new Map<string, { hash: string; size: number; mtimeMs: number }>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = nodePath.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else {
        const st = fs.statSync(abs);
        out.set(nodePath.relative(root, abs), {
          hash: xxh128(fs.readFileSync(abs)),
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
  };
  walk(root);
  return out;
}

/** Tiny baseline JPEG-looking files (fallback when the real samples are absent). */
function syntheticJpeg(i: number): Buffer {
  const soi = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00,
  ]);
  return Buffer.concat([soi, randomBytes(64 * 1024 + i), Buffer.from([0xff, 0xd9])]);
}

const src = (): string => nodePath.join(tmp, 'card');
const ssd = (): string => nodePath.join(tmp, 'SSD');
const hdd = (): string => nodePath.join(tmp, 'HDD');

beforeAll(async () => {
  const mod = (await import(pathToFileURL(HASH_MODULE).href)) as { xxh128Hex: Hasher };
  xxh128 = mod.xxh128Hex;
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-e2e-')));
  const data = nodePath.join(tmp, 'data');
  fs.mkdirSync(data);
  const port = await freePort();
  fs.writeFileSync(nodePath.join(data, 'config.json'), JSON.stringify({ server: { port } }));
  env = { ...process.env, DIT_DATA_DIR: data, DIT_PORT: String(port), DIT_NOTIFY: '0' };
  const dcim = nodePath.join(src(), 'DCIM', '100MSDCF');
  fs.mkdirSync(dcim, { recursive: true });
  fs.mkdirSync(ssd());
  fs.mkdirSync(hdd());
  const samples = fs.existsSync(SAMPLES)
    ? fs
        .readdirSync(SAMPLES)
        .filter((n) => n.toUpperCase().endsWith('.ARW'))
        .sort()
        .slice(0, N_FILES)
    : [];
  usedSamples = samples.length > 0;
  if (usedSamples) {
    // READ-ONLY input (G12): copy-on-write clone when the filesystem supports it.
    for (const n of samples)
      fs.copyFileSync(
        nodePath.join(SAMPLES, n),
        nodePath.join(dcim, n),
        fs.constants.COPYFILE_FICLONE,
      );
  } else {
    const t = new Date('2026-11-02T18:00:00Z');
    for (let i = 0; i < N_FILES; i++) {
      const f = nodePath.join(dcim, `DSC0${String(1000 + i)}.JPG`);
      fs.writeFileSync(f, syntheticJpeg(i));
      fs.utimesSync(f, t, new Date(t.getTime() + i * 60_000));
    }
  }
}, 60_000);

afterAll(() => {
  if (tmp === '') return;
  dit('server', 'stop');
  const info = nodePath.join(tmp, 'data', 'server.json');
  if (fs.existsSync(info)) {
    try {
      process.kill((JSON.parse(fs.readFileSync(info, 'utf8')) as { pid: number }).pid);
    } catch {
      // already gone
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}, 60_000);

describe('gate B: folder source → two destinations, end to end', () => {
  it('scans, plans, approves with the hash, copies, verifies and reports', () => {
    const before = snapshot(src());
    expect(before.size).toBe(N_FILES);

    // scan (auto-starts the engine)
    const scan = ok('scan', '--folder', src());
    const source = (scan.sources as Json[])[0] as {
      scan: { fileCount: number; firstCaptureLocal: string | null };
    };
    expect(source.scan.fileCount).toBe(N_FILES);

    ok('dest', 'add', ssd(), '--name', 'E2E SSD');
    ok('dest', 'add', hdd(), '--name', 'E2E HDD');

    const first = new Date(
      `${(source.scan.firstCaptureLocal ?? '2026-11-02T00:00:00').slice(0, 10)}T12:00:00Z`,
    );
    first.setUTCDate(first.getUTCDate() - 2);
    const start = first.toISOString().slice(0, 10);
    ok(
      'project',
      'create',
      '--name',
      'San Francisco',
      '--start',
      start,
      '--zone',
      'America/Los_Angeles',
    );

    const plan = ok('plan', '--project', 'San Francisco') as {
      planId: string;
      planHash: string;
      approvable: boolean;
      blockers: string[];
      projectFolderName: string;
    };
    expect(plan.blockers).toEqual([]);
    expect(plan.approvable).toBe(true);
    expect(plan.projectFolderName).toMatch(/^Trip - San Francisco - [A-Z][a-z]+ \d{4}$/);

    // approval needs the exact hash the user saw (G10)
    const wrong = dit('approve', plan.planId, '--hash', '0'.repeat(64));
    expect(wrong.code).toBe(1);
    expect((wrong.json.error as { code: string }).code).toBe('PLAN_HASH_MISMATCH');
    const approved = ok('approve', plan.planId, '--hash', plan.planHash);
    expect(approved.state).toBe('approved');

    const job = ok('run', plan.planId, '--wait') as { state: string; sessionId: string };
    expect(job.state).toBe('completed');

    // files renamed into Trip - San Francisco - …/Photos/Day NN - DD.MM.YYYY/ on both drives, hashes match
    const sourceHashes = new Set([...before.values()].map((v) => v.hash));
    for (const root of [ssd(), hdd()]) {
      const project = nodePath.join(root, plan.projectFolderName);
      const days = fs.readdirSync(nodePath.join(project, 'Photos'));
      expect(days.length).toBeGreaterThan(0);
      for (const d of days) expect(d).toMatch(/^Day \d{2} - \d{2}\.\d{2}\.\d{4}$/);
      const copies = days.flatMap((d) =>
        fs
          .readdirSync(nodePath.join(project, 'Photos', d))
          .map((n) => nodePath.join(project, 'Photos', d, n)),
      );
      expect(copies).toHaveLength(N_FILES);
      for (const c of copies) {
        expect(nodePath.basename(c)).toMatch(/^\d{8}_\d{6}_.+_DSC\d+\.(ARW|JPG)$/);
        expect(sourceHashes.has(xxh128(fs.readFileSync(c)))).toBe(true);
      }
      // ASC MHL generation present
      const mhl = fs.readdirSync(nodePath.join(project, 'ascmhl'));
      expect(mhl).toContain('ascmhl_chain.xml');
      expect(mhl.some((n) => /^0001_.*\.mhl$/.test(n))).toBe(true);
      expect(fs.existsSync(nodePath.join(project, '_DIT', 'project.json'))).toBe(true);
      expect(
        fs.readdirSync(nodePath.join(project, '_DIT', 'Reports')).some((n) => n.endsWith('.json')),
      ).toBe(true);
    }

    // registry: every file Verified on both drives (G5)
    const drives = ok('registry', 'drives').drives as { name: string; files: number }[];
    expect(drives.find((d) => d.name === 'E2E SSD')?.files).toBe(N_FILES);
    expect(drives.find((d) => d.name === 'E2E HDD')?.files).toBe(N_FILES);

    const verify = ok('verify', 'San Francisco', '--wait');
    expect(verify.state).toBe('completed');

    const report = ok('report', job.sessionId) as {
      outcome: string;
      accounting: { cardTotal: number; copied: number; balanced: boolean }[];
      integrity: { levels: { name: string; result: string }[]; mhlManifests: string[] };
    };
    expect(report.outcome).toBe('ok');
    expect(report.accounting).toEqual([
      expect.objectContaining({ cardTotal: N_FILES, copied: N_FILES, balanced: true }),
    ]);
    expect(report.integrity.levels.length).toBeGreaterThanOrEqual(2);
    expect(report.integrity.levels.every((l) => l.result === 'pass')).toBe(true);
    expect(report.integrity.mhlManifests.length).toBeGreaterThan(0);

    // G1: the source is byte-for-byte unchanged and nothing was added to it
    const after = snapshot(src());
    expect([...after.entries()].sort()).toEqual([...before.entries()].sort());

    const stop = ok('server', 'stop');
    expect(stop.stopped).toBe(true);
    expect(usedSamples || before.size === N_FILES).toBe(true);
  }, 300_000);
});
