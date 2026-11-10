import { execFile } from 'node:child_process';
import fs from 'node:fs';
import nodePath from 'node:path';
import type { AppPaths } from '../config/index.js';

/** Minimal view of the native OS capabilities reported by the platform layer (task 1.3). */
export interface FfiCapabilities {
  platform: 'darwin' | 'win32' | 'other';
  nocacheRead: boolean;
  fullFsync: boolean;
  renameNoReplace: boolean;
  hideFile: boolean;
  preventSleep: boolean;
  preallocate: boolean;
  errors: string[];
}

export interface DependencyItem {
  name: string;
  required: boolean;
  ok: boolean;
  version?: string;
  detail?: string;
  fix?: string;
}

export interface DependencyReport {
  ok: boolean;
  items: DependencyItem[];
}

export interface PreflightDeps {
  selfTest: () => { ok: boolean; failures: string[] };
  ffiCapabilities: () => FfiCapabilities;
  exiftool: () => Promise<string>;
  paths: AppPaths;
  platform: NodeJS.Platform;
  /** Defaults to `process.versions.node`. */
  nodeVersion?: string;
  /** Resolves the perl version string or rejects when perl is missing. Defaults to running `perl -e`. */
  perl?: () => Promise<string>;
}

export const MIN_NODE = { major: 24, minor: 6 } as const;

type Outcome = Partial<DependencyItem> & { ok: boolean };

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function nodeVersionOk(version: string): boolean {
  const [major, minor] = version.split('.').map((n) => Number.parseInt(n, 10));
  if (major === undefined || minor === undefined || Number.isNaN(major) || Number.isNaN(minor))
    return false;
  return major > MIN_NODE.major || (major === MIN_NODE.major && minor >= MIN_NODE.minor);
}

function defaultPerl(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('perl', ['-e', 'printf("%vd", $^V)'], { timeout: 10_000 }, (err, stdout) => {
      if (err) reject(new Error(`perl not found: ${err.message}`));
      else resolve(stdout.trim());
    });
  });
}

function checkDataDirWritable(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const probe = nodePath.join(dir, `.write-probe-${String(process.pid)}`);
  fs.writeFileSync(probe, 'ok');
  fs.rmSync(probe, { force: true });
}

/** Runs one check; a throw becomes a failed item. A failed item always carries a human `fix`. */
async function check(
  name: string,
  required: boolean,
  fix: string,
  fn: () => Promise<Outcome> | Outcome,
): Promise<DependencyItem> {
  try {
    const r = await fn();
    return r.ok ? { name, required, ...r } : { name, required, fix, ...r };
  } catch (e) {
    return { name, required, ok: false, detail: msg(e), fix };
  }
}

export async function runDependencyPreflight(deps: PreflightDeps): Promise<DependencyReport> {
  const items: DependencyItem[] = [];
  const nativePlatform = deps.platform === 'darwin' || deps.platform === 'win32';
  const nodeVersion = deps.nodeVersion ?? process.versions.node;

  items.push(
    await check('node', true, 'Install Node.js 24.6 or newer from https://nodejs.org', () => ({
      ok: nodeVersionOk(nodeVersion),
      version: nodeVersion,
      detail: `requires >= ${String(MIN_NODE.major)}.${String(MIN_NODE.minor)}`,
    })),
  );

  items.push(
    await check(
      'xxh128-selftest',
      true,
      'Reinstall dependencies (pnpm install); the native hash binding failed its test vectors',
      () => {
        const r = deps.selfTest();
        return { ok: r.ok, ...(r.ok ? {} : { detail: r.failures.join('; ') }) };
      },
    ),
  );

  items.push(
    await check(
      'ffi-capabilities',
      nativePlatform,
      'Reinstall dependencies (pnpm install) to restore the koffi native binding',
      () => {
        const c = deps.ffiCapabilities();
        const missing: string[] = [];
        if (nativePlatform) {
          if (!c.fullFsync) missing.push('fullFsync');
          if (!c.renameNoReplace) missing.push('renameNoReplace');
        }
        const errs = c.errors.length > 0 ? ` (${c.errors.join('; ')})` : '';
        return {
          ok: missing.length === 0,
          detail:
            missing.length > 0 ? `missing: ${missing.join(', ')}${errs}` : `platform ${c.platform}`,
        };
      },
    ),
  );

  // Warning only: without no-cache reads, verification is covered by a cold verify pass.
  items.push(
    await check(
      'ffi-nocache',
      false,
      'No-cache reads are unavailable: files will be marked for cold verification',
      () => {
        const c = deps.ffiCapabilities();
        return {
          ok: !nativePlatform || c.nocacheRead,
          detail: c.nocacheRead ? 'available' : 'unavailable; cold verify will cover',
        };
      },
    ),
  );

  items.push(
    await check(
      'exiftool',
      true,
      'Reinstall dependencies (pnpm install) or install ExifTool (e.g. brew install exiftool)',
      async () => {
        const version = await deps.exiftool();
        return { ok: version.length > 0, version };
      },
    ),
  );

  if (deps.platform === 'darwin') {
    items.push(
      await check(
        'perl',
        true,
        'Install Xcode Command Line Tools: xcode-select --install',
        async () => {
          const version = await (deps.perl ?? defaultPerl)();
          return { ok: version.length > 0, version };
        },
      ),
    );
  }

  items.push(
    await check(
      'app-data-dir',
      true,
      `Make ${deps.paths.dataDir} writable by the current user`,
      () => {
        checkDataDirWritable(deps.paths.dataDir);
        return { ok: true, detail: deps.paths.dataDir };
      },
    ),
  );

  return { ok: items.every((i) => !i.required || i.ok), items };
}
