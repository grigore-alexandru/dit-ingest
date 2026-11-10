import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVENTS_PROTOCOL, ServerEventSchema, StatusResponseSchema } from '@dit/shared';
import { App } from '../app/index.js';
import { resolveAppPaths } from '../config/index.js';
import { createLogger } from '../log/index.js';
import type { PlatformProvider } from '../platform/index.js';
import { startApiServer } from './index.js';

const TOKEN = 'a'.repeat(64);
const noVolumes: PlatformProvider = {
  listVolumes: () => Promise.resolve([]),
  watchVolumes: () => ({ close: () => undefined }),
  eject: () => Promise.resolve(),
  preventSleep: () => ({ release: () => undefined }),
  machineKind: () => Promise.resolve('laptop'),
};

let tmp: string;
let app: App;
let server: FastifyInstance;
let base: string;
let port: number;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => {
        resolve(typeof a === 'object' && a !== null ? a.port : 0);
      });
    });
  });
}

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'dit-api-')));
  const paths = resolveAppPaths({ env: { DIT_DATA_DIR: nodePath.join(tmp, 'data') } });
  const webDir = nodePath.join(tmp, 'web');
  fs.mkdirSync(webDir);
  fs.writeFileSync(
    nodePath.join(webDir, 'index.html'),
    '<html><head><title>x</title></head><body></body></html>',
  );
  app = await App.create({
    paths,
    provider: noVolumes,
    logger: createLogger({ paths, destination: 'memory' }),
  });
  port = await freePort();
  base = `http://127.0.0.1:${String(port)}`;
  server = await startApiServer({ app, port, token: TOKEN, webDir });
});

afterAll(async () => {
  await server.close();
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const auth = { Authorization: `Bearer ${TOKEN}` };

describe('API server', () => {
  it('requires the bearer token and answers with the contract shape', async () => {
    const no = await fetch(`${base}/api/status`);
    expect(no.status).toBe(401);
    expect(((await no.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');
    const yes = await fetch(`${base}/api/status`, { headers: auth });
    expect(yes.status).toBe(200);
    expect(StatusResponseSchema.safeParse(await yes.json()).success).toBe(true);
  });

  it('rejects foreign origins (DNS rebinding / CSRF)', async () => {
    const r = await fetch(`${base}/api/status`, {
      headers: { ...auth, Origin: 'http://evil.example' },
    });
    expect(r.status).toBe(403);
  });

  it('validates input with a typed error envelope', async () => {
    const r = await fetch(`${base}/api/plans/not-a-uuid`, { headers: auth });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
  });

  it('serves the UI with the token injected', async () => {
    const html = await (await fetch(`${base}/some/client/route`)).text();
    expect(html).toContain(`window.__DIT_TOKEN__="${TOKEN}"`);
  });

  it('refuses to make a destination inside a folder source (G1)', async () => {
    const src = nodePath.join(tmp, 'card');
    fs.mkdirSync(nodePath.join(src, 'DCIM'), { recursive: true });
    const scan = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPaths: [src] }),
    });
    expect(scan.status).toBe(200);
    const r = await fetch(`${base}/api/destinations`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: nodePath.join(src, 'DCIM') }),
    });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      'SOURCE_WRITE_FORBIDDEN',
    );
    expect(fs.readdirSync(nodePath.join(src, 'DCIM'))).toEqual([]);
  });

  it('authenticates the event socket by subprotocol and says hello', async () => {
    const url = `ws://127.0.0.1:${String(port)}/api/events`;
    const denied = new WebSocket(url, [EVENTS_PROTOCOL, 'bearer.wrong']);
    await new Promise<void>((resolve) => {
      denied.onerror = () => {
        resolve();
      };
      denied.onclose = () => {
        resolve();
      };
    });
    expect(denied.readyState).toBe(WebSocket.CLOSED);

    const ws = new WebSocket(url, [EVENTS_PROTOCOL, `bearer.${TOKEN}`]);
    const first = await new Promise<unknown>((resolve, reject) => {
      ws.onmessage = (m) => {
        resolve(JSON.parse(String(m.data)));
      };
      ws.onerror = () => {
        reject(new Error('socket error'));
      };
    });
    expect(ws.protocol).toBe(EVENTS_PROTOCOL);
    const ev = ServerEventSchema.parse(first);
    expect(ev.type).toBe('hello');
    ws.close();
  });
});
