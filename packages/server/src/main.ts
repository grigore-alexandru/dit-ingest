import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  buildPreflightDeps,
  runDependencyPreflight,
  type PreflightDeps,
} from './preflight/index.js';

// Placeholder: the real server arrives in phase 7. The file exists so builds and workspace links work.
export async function startServer(): Promise<void> {
  await Promise.resolve();
}

/** Prints the preflight report as JSON; returns the process exit code (0 = all required deps OK, 2 otherwise). */
export async function runPreflightCli(
  deps: PreflightDeps,
  write: (text: string) => void,
): Promise<number> {
  const report = await runDependencyPreflight(deps);
  write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 2;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
}

if (isEntryPoint() && process.argv.includes('--preflight')) {
  runPreflightCli(buildPreflightDeps(), (t) => process.stdout.write(t)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 2;
    },
  );
}
