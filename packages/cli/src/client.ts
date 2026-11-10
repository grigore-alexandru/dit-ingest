import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiErrorSchema } from '@dit/shared';

/** Error with a stable code; the CLI prints `{ error: { code, message, details } }` and exits non-zero. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** Same rules as the server's `resolveAppPaths` (DIT_DATA_DIR override, else the per-user app data folder). */
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.DIT_DATA_DIR;
  if (override !== undefined && override !== '') return override;
  const home = os.homedir();
  if (platform === 'win32') {
    const base =
      env.APPDATA !== undefined && env.APPDATA !== ''
        ? env.APPDATA
        : nodePath.join(home, 'AppData', 'Roaming');
    return nodePath.join(base, 'DIT Ingest');
  }
  if (platform === 'darwin')
    return nodePath.join(home, 'Library', 'Application Support', 'DIT Ingest');
  return nodePath.join(home, '.local', 'share', 'DIT Ingest');
}

export interface ServerInfo {
  url: string;
  port: number;
  pid: number;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function configuredPort(dir: string, env: NodeJS.ProcessEnv): number {
  if (env.DIT_PORT !== undefined && env.DIT_PORT !== '') return Number(env.DIT_PORT);
  const cfg = readJson(nodePath.join(dir, 'config.json')) as { server?: { port?: number } } | null;
  return cfg?.server?.port ?? 47811;
}

export function serverMainPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DIT_SERVER_MAIN !== undefined && env.DIT_SERVER_MAIN !== '') return env.DIT_SERVER_MAIN;
  return fileURLToPath(new URL('../../server/dist/main.js', import.meta.url));
}

export class ApiClient {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.dir = dataDir(env);
  }

  info(): ServerInfo | null {
    return readJson(nodePath.join(this.dir, 'server.json')) as ServerInfo | null;
  }

  token(): string {
    try {
      return fs.readFileSync(nodePath.join(this.dir, 'api-token'), 'utf8').trim();
    } catch {
      return '';
    }
  }

  baseUrl(): string {
    return this.info()?.url ?? `http://127.0.0.1:${String(configuredPort(this.dir, this.env))}`;
  }

  async ping(): Promise<boolean> {
    const info = this.info();
    if (info === null) return false;
    try {
      const res = await fetch(`${info.url}/api/status`, {
        headers: { Authorization: `Bearer ${this.token()}` },
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Starts the engine detached (it outlives the CLI) and waits until it answers. */
  async startServer(timeoutMs = 45_000): Promise<ServerInfo> {
    if (await this.ping()) {
      const info = this.info();
      if (info !== null) return info;
    }
    const main = serverMainPath(this.env);
    if (!fs.existsSync(main))
      throw new CliError(
        'DEPENDENCY_MISSING',
        `Engine not built (${main}); run pnpm build`,
        { main },
        3,
      );
    fs.mkdirSync(nodePath.join(this.dir, 'logs'), { recursive: true });
    const out = fs.openSync(nodePath.join(this.dir, 'logs', 'server-stdio.log'), 'a');
    const child = spawn(process.execPath, [main], {
      detached: true,
      stdio: ['ignore', out, out],
      env: this.env,
      windowsHide: true,
    });
    child.unref();
    fs.closeSync(out);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.ping()) {
        const info = this.info();
        if (info !== null) return info;
      }
      if (child.exitCode !== null && child.exitCode !== 0) break;
    }
    throw new CliError(
      'SERVER_START_FAILED',
      `The engine did not start; see ${nodePath.join(this.dir, 'logs', 'server-stdio.log')}`,
      {},
      3,
    );
  }

  async stopServer(): Promise<boolean> {
    if (!(await this.ping())) return false;
    await this.request('POST', '/api/shutdown', {}).catch(() => undefined);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      if (!(await this.ping()) && this.info() === null) return true;
    }
    return !(await this.ping());
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    autoStart = true,
  ): Promise<T> {
    if (autoStart && !(await this.ping())) await this.startServer();
    const init: RequestInit = { method, headers: { Authorization: `Bearer ${this.token()}` } };
    if (body !== undefined && method !== 'GET' && method !== 'DELETE') {
      (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl()}${path}`, init);
    } catch (e) {
      throw new CliError(
        'SERVER_UNREACHABLE',
        `Cannot reach the engine: ${(e as Error).message}`,
        {},
        3,
      );
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = text;
    }
    if (!res.ok) {
      const parsed = ApiErrorSchema.safeParse(json);
      if (parsed.success) {
        const e = parsed.data.error;
        throw new CliError(e.code, e.message, e.details ?? {});
      }
      throw new CliError('HTTP_ERROR', `HTTP ${String(res.status)}`, { body: text.slice(0, 500) });
    }
    return json as T;
  }
}
