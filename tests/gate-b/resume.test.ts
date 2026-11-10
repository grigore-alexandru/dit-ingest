import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * G9 end to end: an ingest started through the app is killed with SIGKILL mid-copy; after a restart the job is
 * listed as interrupted, recovery left no temp or unverified final-named file, and resume finishes the job
 * with every copy verified and the source untouched.
 */
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CLI = nodePath.join(REPO, 'packages/cli/dist/index.js');
const HASH_MODULE = nodePath.join(REPO, 'packages/server/dist/hash/index.js');
const N_FILES = 300;
const FILE_BYTES = 320 * 1024; // many small files: the copy lasts long enough to be killed half-way

type Json = Record<string, unknown>;
type Hasher = (data: Uint8Array) => string;
interface JobJson {
  jobId: string;
  state: string;
  sessionId: string;
  progress: { totals: { files: number; filesVerified: number } };
}

let tmp = '';
let env: NodeJS.ProcessEnv = {};
let xxh128: Hasher;

function ok(...args: string[]): Json {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: 'utf8',
    timeout: 240_000,
  });
  if (r.status !== 0)
    throw new Error(`dit ${args.join(' ')} → exit ${String(r.status)}: ${r.stdout} ${r.stderr}`);
  return JSON.parse(r.stdout) as Json;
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

function files(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = nodePath.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(abs);
    }
  };
  walk(root);
  return out.sort();
}

const data = (): string => nodePath.join(tmp, 'data');
const src = (): string => nodePath.join(tmp, 'card');
const dests = (): string[] => [nodePath.join(tmp, 'SSD'), nodePath.join(tmp, 'HDD')];
const media = (root: string): string[] =>
  files(root).filter((f) => !f.split(nodePath.sep).some((s) => s === '_DIT' || s === 'ascmhl'));

async function api(method: 'GET' | 'POST', path: string, body?: unknown): Promise<JobJson> {
  const info = JSON.parse(fs.readFileSync(nodePath.join(data(), 'server.json'), 'utf8')) as {
    url: string;
  };
  const token = fs.readFileSync(nodePath.join(data(), 'api-token'), 'utf8').trim();
  const res = await fetch(`${info.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return (await res.json()) as JobJson;
}

beforeAll(async () => {
  const mod = (await import(pathToFileURL(HASH_MODULE).href)) as { xxh128Hex: Hasher };
  xxh128 = mod.xxh128Hex;
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-resume-')));
  fs.mkdirSync(data());
  const port = await freePort();
  fs.writeFileSync(nodePath.join(data(), 'config.json'), JSON.stringify({ server: { port } }));
  env = { ...process.env, DIT_DATA_DIR: data(), DIT_PORT: String(port), DIT_NOTIFY: '0' };
  const dcim = nodePath.join(src(), 'DCIM', '100MSDCF');
  fs.mkdirSync(dcim, { recursive: true });
  for (const d of dests()) fs.mkdirSync(d);
  const t = new Date('2026-11-02T18:00:00Z');
  const soi = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00,
  ]);
  for (let i = 0; i < N_FILES; i++) {
    const f = nodePath.join(dcim, `DSC0${String(1000 + i)}.JPG`);
    fs.writeFileSync(
      f,
      Buffer.concat([soi, randomBytes(FILE_BYTES - soi.length - 2), Buffer.from([0xff, 0xd9])]),
    );
    fs.utimesSync(f, t, new Date(t.getTime() + i * 60_000));
  }
}, 60_000);

afterAll(() => {
  if (tmp === '') return;
  spawnSync(process.execPath, [CLI, 'server', 'stop'], { env, timeout: 30_000 });
  fs.rmSync(tmp, { recursive: true, force: true });
}, 60_000);

describe('G9: SIGKILL mid-copy, restart, resume', () => {
  it('leaves a consistent state and resumes to a fully verified ingest', async () => {
    const before = new Map(
      files(src()).map((f) => [
        f,
        { hash: xxh128(fs.readFileSync(f)), mtimeMs: fs.statSync(f).mtimeMs },
      ]),
    );
    const sourceHashes = new Set([...before.values()].map((v) => v.hash));

    ok('scan', '--folder', src());
    ok('dest', 'add', dests()[0] ?? '', '--name', 'Resume SSD');
    ok('dest', 'add', dests()[1] ?? '', '--name', 'Resume HDD');
    ok(
      'project',
      'create',
      '--name',
      'Resume',
      '--start',
      '2026-11-01',
      '--zone',
      'Europe/Bucharest',
    );
    const plan = ok('plan', '--project', 'Resume') as {
      planId: string;
      planHash: string;
      projectFolderName: string;
    };
    ok('approve', plan.planId, '--hash', plan.planHash);
    const started = await api('POST', '/api/jobs', { planId: plan.planId });
    const pid = (
      JSON.parse(fs.readFileSync(nodePath.join(data(), 'server.json'), 'utf8')) as { pid: number }
    ).pid;

    // kill -9 as soon as some (not all) files are verified
    let seen: JobJson = started;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      seen = await api('GET', `/api/jobs/${started.jobId}`);
      const t = seen.progress.totals;
      if (t.filesVerified >= 1 || seen.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 5));
    }
    process.kill(pid, 'SIGKILL');
    expect(seen.state).toBe('running');
    expect(seen.progress.totals.filesVerified).toBeLessThan(seen.progress.totals.files);
    await new Promise((r) => setTimeout(r, 300));

    // restart (the CLI auto-starts the engine): the job is interrupted, recovery ran
    const after = ok('job', started.jobId) as unknown as JobJson;
    expect(after.state).toBe('interrupted');
    for (const d of dests()) {
      const all = files(d);
      expect(all.filter((f) => nodePath.basename(f).endsWith('.part'))).toEqual([]);
      // every final-named media file is a verified copy (its content equals a source file)
      for (const f of media(d)) expect(sourceHashes.has(xxh128(fs.readFileSync(f)))).toBe(true);
    }

    ok('job', started.jobId, '--resume');
    let done = ok('job', started.jobId, '--wait') as unknown as JobJson;
    for (let i = 0; i < 60 && done.state !== 'completed' && done.state !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 500));
      done = ok('job', started.jobId, '--wait') as unknown as JobJson;
    }
    expect(done.state).toBe('completed');
    expect(done.progress.totals.filesVerified).toBe(N_FILES);

    for (const d of dests()) {
      const copies = media(d);
      expect(copies).toHaveLength(N_FILES);
      expect(new Set(copies.map((f) => xxh128(fs.readFileSync(f))))).toEqual(sourceHashes);
      expect(files(d).filter((f) => f.endsWith('.part'))).toEqual([]);
    }
    const drives = ok('registry', 'drives').drives as { name: string; files: number }[];
    expect(drives.find((d) => d.name === 'Resume SSD')?.files).toBe(N_FILES);
    expect(drives.find((d) => d.name === 'Resume HDD')?.files).toBe(N_FILES);
    const report = ok('report', done.sessionId) as {
      accounting: { cardTotal: number; copied: number; balanced: boolean }[];
    };
    expect(report.accounting).toEqual([
      expect.objectContaining({ cardTotal: N_FILES, copied: N_FILES, balanced: true }),
    ]);

    // G1: source unchanged
    const now = new Map(
      files(src()).map((f) => [
        f,
        { hash: xxh128(fs.readFileSync(f)), mtimeMs: fs.statSync(f).mtimeMs },
      ]),
    );
    expect([...now.entries()].sort()).toEqual([...before.entries()].sort());
  }, 300_000);
});
