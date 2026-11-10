#!/usr/bin/env node
import fs from 'node:fs';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateToken, startApiServer, writeTokenFile } from './api/index.js';
import { App } from './app/index.js';
import { systemClock } from './clock/index.js';
import { loadConfig, resolveAppPaths, type AppPaths } from './config/index.js';
import { isDitError } from './errors/index.js';
import { acquireInstanceLock } from './lock/index.js';
import { createLogger } from './log/index.js';
import {
  buildPreflightDeps,
  runDependencyPreflight,
  type PreflightDeps,
} from './preflight/index.js';

export { App } from './app/index.js';
export { startApiServer } from './api/index.js';

function readVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return (JSON.parse(raw) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

/** `server.json` in app data: how the CLI finds the running engine. */
export function serverInfoFile(paths: AppPaths): string {
  return nodePath.join(paths.dataDir, 'server.json');
}

export interface RunningServer {
  url: string;
  port: number;
  stop(): Promise<void>;
}

/**
 * Starts the engine: config + app paths, single-instance lock, App (devices, registries, jobs), API server on
 * 127.0.0.1 with a fresh bearer token (written 0600 to the app data folder). Port: `DIT_PORT` or config.
 */
export async function startServer(
  opts: { env?: NodeJS.ProcessEnv; onShutdownRequest?: () => void } = {},
): Promise<RunningServer> {
  const env = opts.env ?? process.env;
  const paths = resolveAppPaths({ env });
  fs.mkdirSync(paths.dataDir, { recursive: true });
  const config = await loadConfig(paths);
  const port =
    env.DIT_PORT !== undefined && env.DIT_PORT !== '' ? Number(env.DIT_PORT) : config.server.port;
  const lock = await acquireInstanceLock(paths, port, systemClock, { holdPort: false });
  const logger = createLogger({ paths });
  let app: App | null = null;
  try {
    // DIT_NOTIFY=0 silences OS notifications (tests, headless runs); events still reach the UI.
    const quiet = env.DIT_NOTIFY === '0' ? { notifier: { notify: () => Promise.resolve() } } : {};
    app = await App.create({ paths, config, logger, version: readVersion(), ...quiet });
    const token = generateToken();
    writeTokenFile(paths.tokenFile, token);
    const server = await startApiServer({
      app,
      port,
      token,
      ...(opts.onShutdownRequest === undefined ? {} : { onShutdown: opts.onShutdownRequest }),
    });
    const url = `http://127.0.0.1:${String(port)}`;
    fs.writeFileSync(
      serverInfoFile(paths),
      `${JSON.stringify({ url, port, pid: process.pid, startedAt: app.startedAt, version: app.version }, null, 2)}\n`,
      { mode: 0o600 },
    );
    logger.info({ url }, 'DIT Ingest engine started');
    const running = app;
    let stopped = false;
    return {
      url,
      port,
      async stop() {
        if (stopped) return;
        stopped = true;
        await server.close();
        await running.close();
        fs.rmSync(serverInfoFile(paths), { force: true });
        await logger.flush();
        await lock.release();
      },
    };
  } catch (e) {
    await app?.close().catch(() => undefined);
    await lock.release();
    throw e;
  }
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

if (isEntryPoint()) {
  if (process.argv.includes('--preflight')) {
    runPreflightCli(buildPreflightDeps(), (t) => process.stdout.write(t)).then(
      (code) => {
        process.exitCode = code;
      },
      (e: unknown) => {
        process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
        process.exitCode = 2;
      },
    );
  } else {
    let running: RunningServer | null = null;
    const shutdown = (): void => {
      if (running === null) process.exit(0);
      running.stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    startServer({ onShutdownRequest: shutdown }).then(
      (s) => {
        running = s;
        process.stdout.write(`DIT Ingest engine listening on ${s.url}\n`);
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      },
      (e: unknown) => {
        const code = isDitError(e) ? e.code : 'INTERNAL';
        process.stderr.write(
          `${JSON.stringify({ error: { code, message: e instanceof Error ? e.message : String(e) } })}\n`,
        );
        process.exitCode = code === 'LOCKED' ? 3 : 2;
      },
    );
  }
}
