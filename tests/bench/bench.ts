/**
 * `pnpm bench` — engine copy vs the native copy tool (macOS `cp -R`, Windows `robocopy`), spec acceptance:
 *   copy phase ≥ 95 % of native throughput for large files, ≥ 90 % for small files,
 *   time to "verified" ≤ native copy + 10 %.
 * Datasets (temp dir, deleted afterwards): 4 × 256 MiB and 1000 × 100 KiB. Needs `pnpm build` first.
 */
import { spawnSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIB = 1024 * 1024;
/** Optional engine copy settings to compare (JSON, e.g. '{"blocksInFlight":8}'). */
const COPY = JSON.parse(process.env.DIT_BENCH_COPY ?? '{}') as Record<string, unknown>;
const REPO = fileURLToPath(new URL('../../', import.meta.url));

interface Item {
  itemId: string;
  sourceAbsPath: string;
  sourceRelPath: string;
  sizeBytes: number;
  mtimeMs: number;
  targets: { destinationId: string; destRoot: string; relPath: string }[];
}
interface Snapshot {
  files: { itemId: string; status: string }[];
}
type EngineEvent = { type: 'progress'; snapshot: Snapshot } | { type: string };
interface Job {
  on(l: (e: EngineEvent) => void): void;
  start(): Promise<{ state: string; verified: number }>;
}
interface EngineModule {
  CopyJob: new (plan: unknown, deps: unknown, opts?: { jobId?: string }) => Job;
  createRealIo: () => unknown;
}

function writeRandom(file: string, bytes: number, buf: Buffer): void {
  const fd = fs.openSync(file, 'w');
  try {
    for (let done = 0; done < bytes;) {
      const n = Math.min(buf.length, bytes - done);
      randomFillSync(buf, 0, n);
      fs.writeSync(fd, buf, 0, n);
      done += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir).map((n) => nodePath.join(dir, n));
}

/** Reads every file once so both contenders start from the same (warm) source cache. */
function warm(files: string[]): void {
  const buf = Buffer.allocUnsafe(8 * MIB);
  for (const f of files) {
    const fd = fs.openSync(f, 'r');
    try {
      while (fs.readSync(fd, buf, 0, buf.length, null) > 0);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function nativeCopy(src: string, dst: string): number {
  const t0 = performance.now();
  const r =
    process.platform === 'win32'
      ? spawnSync('robocopy', [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], {
          stdio: 'ignore',
        })
      : spawnSync('cp', ['-R', src, dst], { stdio: 'ignore' });
  const ms = performance.now() - t0;
  const okCode = process.platform === 'win32' ? (r.status ?? 16) < 8 : r.status === 0;
  if (!okCode) throw new Error(`native copy failed (${String(r.status)})`);
  return ms;
}

async function engineCopy(
  engine: EngineModule,
  files: string[],
  destRoot: string,
  work: string,
): Promise<{ copyMs: number; verifiedMs: number }> {
  const items: Item[] = files.map((abs) => {
    const st = fs.statSync(abs);
    const rel = nodePath.basename(abs);
    return {
      itemId: rel,
      sourceAbsPath: abs,
      sourceRelPath: rel,
      sizeBytes: st.size,
      mtimeMs: st.mtimeMs,
      targets: [{ destinationId: 'D', destRoot, relPath: `Bench/Media/${rel}` }],
    };
  });
  const verified = new Set<string>();
  const sink = {
    commitBatch(records: { itemId: string }[]): Promise<void> {
      for (const r of records) verified.add(r.itemId);
      return Promise.resolve();
    },
    isVerified: () => Promise.resolve(false),
  };
  const srcDir = nodePath.dirname(files[0] ?? '');
  const guard = {
    assertWritable(p: string): void {
      if (p === srcDir || p.startsWith(srcDir + nodePath.sep))
        throw new Error(`write to source: ${p}`);
    },
  };
  const job = new engine.CopyJob(
    {
      planId: 'bench',
      planHash: 'bench',
      sessionId: `bench-${String(Date.now())}`,
      items,
      destinations: [
        { destinationId: 'D', root: destRoot, physicalDiskKey: 'bench', deviceKind: 'ssd' },
      ],
      mode: 'parallel',
    },
    {
      io: engine.createRealIo(),
      guard,
      sink,
      journalDir: nodePath.join(work, 'journal'),
      progressHz: 10,
      copy: COPY,
    },
  );
  // Copy phase ends when no file is waiting for or in its copy (all are verifying or done).
  const status = new Map<string, string>(items.map((i) => [i.itemId, 'Pending']));
  let copyEnd = 0;
  const t0 = performance.now();
  job.on((e) => {
    if (e.type !== 'progress' || copyEnd > 0) return;
    for (const f of (e as { snapshot: Snapshot }).snapshot.files) status.set(f.itemId, f.status);
    if ([...status.values()].every((s) => s !== 'Pending' && s !== 'Copying'))
      copyEnd = performance.now();
  });
  const summary = await job.start();
  const verifiedMs = performance.now() - t0;
  if (summary.state !== 'completed' || verified.size !== items.length)
    throw new Error(
      `engine job ${summary.state}, ${String(verified.size)}/${String(items.length)} verified`,
    );
  return { copyMs: (copyEnd > 0 ? copyEnd : performance.now()) - t0, verifiedMs };
}

async function main(): Promise<void> {
  const engine = (await import(
    pathToFileURL(nodePath.join(REPO, 'packages/server/dist/engine/index.js')).href
  )) as EngineModule;
  const tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-bench-')));
  const rows: {
    name: string;
    bytes: number;
    nativeMs: number;
    copyMs: number;
    verifiedMs: number;
    copyTarget: number;
  }[] = [];
  try {
    const buf = Buffer.allocUnsafe(8 * MIB);
    const large = nodePath.join(tmp, 'src-large');
    const small = nodePath.join(tmp, 'src-small');
    fs.mkdirSync(large);
    fs.mkdirSync(small);
    process.stdout.write('writing datasets… ');
    for (let i = 0; i < 4; i++)
      writeRandom(nodePath.join(large, `L${String(i)}.bin`), 256 * MIB, buf);
    for (let i = 0; i < 1000; i++)
      writeRandom(nodePath.join(small, `S${String(i).padStart(4, '0')}.bin`), 100 * 1024, buf);
    process.stdout.write('done\n');

    for (const [name, src, copyTarget] of [
      ['large 4 × 256 MiB', large, 0.95],
      ['small 1000 × 100 KiB', small, 0.9],
    ] as const) {
      const files = listFiles(src);
      const bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
      warm(files);
      const nativeDst = nodePath.join(tmp, 'native');
      const nativeMs = nativeCopy(src, nativeDst);
      fs.rmSync(nativeDst, { recursive: true, force: true });
      warm(files);
      const dest = nodePath.join(tmp, 'engine');
      fs.mkdirSync(dest);
      const r = await engineCopy(engine, files, dest, tmp);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.rmSync(nodePath.join(tmp, 'journal'), { recursive: true, force: true });
      rows.push({ name, bytes, nativeMs, copyMs: r.copyMs, verifiedMs: r.verifiedMs, copyTarget });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const mbs = (bytes: number, ms: number): string =>
    `${(bytes / 1e6 / (ms / 1000)).toFixed(0)} MB/s`;
  const pct = (x: number): string => `${(x * 100).toFixed(0)} %`;
  const tool = process.platform === 'win32' ? 'robocopy' : 'cp -R';
  console.log(
    `\n| dataset | ${tool} | engine copy phase | copy vs native (target) | engine verified | verified vs native (target ≤ 110 %) |`,
  );
  console.log('|---|---|---|---|---|---|');
  let pass = true;
  for (const r of rows) {
    const copyRatio = r.nativeMs / r.copyMs;
    const verRatio = r.verifiedMs / r.nativeMs;
    const okCopy = copyRatio >= r.copyTarget;
    const okVer = verRatio <= 1.1;
    pass &&= okCopy && okVer;
    console.log(
      `| ${r.name} | ${(r.nativeMs / 1000).toFixed(2)} s (${mbs(r.bytes, r.nativeMs)}) | ${(r.copyMs / 1000).toFixed(2)} s (${mbs(r.bytes, r.copyMs)}) | ${pct(copyRatio)} (≥ ${pct(r.copyTarget)}) ${okCopy ? 'PASS' : 'FAIL'} | ${(r.verifiedMs / 1000).toFixed(2)} s | ${pct(verRatio)} ${okVer ? 'PASS' : 'FAIL'} |`,
    );
  }
  console.log(pass ? '\nall acceptance criteria met' : '\nsome acceptance criteria NOT met');
}

main().catch((e: unknown) => {
  console.error(e);
  process.exitCode = 1;
});
