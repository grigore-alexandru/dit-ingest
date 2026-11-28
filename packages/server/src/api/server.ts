import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { Duplex } from 'node:stream';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  API_ROUTES,
  EVENTS_BEARER_PREFIX,
  EVENTS_PATH,
  EVENTS_PROTOCOL,
  TOKEN_GLOBAL,
  type ApiRouteName,
} from '@dit/shared';
import type { z } from 'zod';
import {
  App,
  approveRename,
  approveSync,
  attachNarrative,
  eject,
  getReport,
  history,
  listReports,
  proposeRename,
  proposeSync,
  reportFile,
  startIngest,
  startVerify,
  type AppEvent,
} from '../app/index.js';
import { DitError, isDitError, type DitErrorCode } from '../errors/index.js';

export interface ApiServerOptions {
  app: App;
  port: number;
  token: string;
  /** Built web UI folder (index.html + assets); defaults to `packages/web/dist`. */
  webDir?: string;
  /** `POST /api/shutdown` (used by `dit server stop`, portable to Windows where signals are not). */
  onShutdown?: () => void;
}

const STATUS: Partial<Record<DitErrorCode, number>> = {
  INVALID_INPUT: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  PLAN_EXPIRED: 409,
  PLAN_HASH_MISMATCH: 409,
  PLAN_NOT_APPROVABLE: 409,
  NOT_SAFE_TO_EJECT: 409,
  LOCKED: 409,
  NAME_COLLISION: 409,
  SOURCE_WRITE_FORBIDDEN: 409,
  DESTINATION_IS_SOURCE: 409,
  DESTINATION_GONE: 409,
  SOURCE_GONE: 409,
  AMBIGUOUS_SOURCE: 409,
  NO_SPACE: 409,
  DEPENDENCY_MISSING: 503,
};

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** Token file in app data, readable by the user only (0600). */
export function writeTokenFile(file: string, token: string): void {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function defaultWebDir(): string {
  return fileURLToPath(new URL('../../../web/dist/', import.meta.url));
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  void reply
    .code(status)
    .header('cache-control', 'no-store')
    .send({ error: { code, message, ...(details === undefined ? {} : { details }) } });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

type Handler = (input: {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
}) => Promise<unknown>;

function handlers(app: App): Record<ApiRouteName, Handler> {
  type In<N extends ApiRouteName, K extends 'params' | 'query' | 'body'> =
    (typeof API_ROUTES)[N] extends Record<K, infer S>
      ? S extends z.ZodTypeAny
        ? z.output<S>
        : never
      : never;
  const p = <N extends ApiRouteName>(_n: N, v: unknown) => v as In<N, 'params'>;
  const b = <N extends ApiRouteName>(_n: N, v: unknown) => v as In<N, 'body'>;
  const q = <N extends ApiRouteName>(_n: N, v: unknown) => v as In<N, 'query'>;
  return {
    getStatus: () => app.status(),
    getSources: async () => ({ sources: await app.sources() }),
    getDestinations: async () => ({ destinations: await app.destinations() }),
    addDestination: async ({ body }) => {
      const x = b('addDestination', body);
      return { destination: await app.addDestination(x.path, x.name) };
    },
    listProjects: async () => ({ projects: await app.listProjects() }),
    getProject: ({ params }) => app.toApiProject(p('getProject', params).id),
    createProject: ({ body }) => app.createProject(b('createProject', body)),
    updateProject: ({ params, body }) =>
      app.updateProject(p('updateProject', params).id, b('updateProject', body)),
    deleteProject: ({ params }) =>
      Promise.resolve(app.deleteProject(p('deleteProject', params).id)),
    scan: async ({ body }) => {
      const x = b('scan', body);
      return { sources: await app.scan(x.sources, x.folderPaths) };
    },
    buildPlan: ({ body }) => app.buildPlan(b('buildPlan', body)),
    getPlan: ({ params }) => Promise.resolve(app.apiPlan(p('getPlan', params).id)),
    editPlan: ({ params, body }) =>
      Promise.resolve(app.editPlan(p('editPlan', params).id, b('editPlan', body))),
    approvePlan: ({ params, body }) =>
      Promise.resolve(
        app.approvePlan(p('approvePlan', params).id, b('approvePlan', body).planHash),
      ),
    createJob: ({ body }) => startIngest(app, b('createJob', body).planId),
    getJob: ({ params }) => Promise.resolve(app.apiJob(p('getJob', params).id)),
    pauseJob: ({ params }) => app.jobAction(p('pauseJob', params).id, 'pause'),
    resumeJob: ({ params }) => app.jobAction(p('resumeJob', params).id, 'resume'),
    cancelJob: ({ params }) => app.jobAction(p('cancelJob', params).id, 'cancel'),
    verify: ({ body }) => {
      const x = b('verify', body);
      return startVerify(app, x.target, x.mode);
    },
    proposeSync: ({ body }) => proposeSync(app, b('proposeSync', body).projectId),
    approveSync: ({ params, body }) =>
      Promise.resolve(approveSync(app, p('approveSync', params).id, b('approveSync', body))),
    proposeRename: ({ body }) => proposeRename(app, b('proposeRename', body)),
    approveRename: ({ params, body }) =>
      approveRename(app, p('approveRename', params).id, b('approveRename', body)),
    listReports: ({ query }) => {
      const x = q('listReports', query);
      return Promise.resolve({ reports: listReports(app, x.projectId, x.limit) });
    },
    getReport: ({ params }) => Promise.resolve(getReport(app, p('getReport', params).id)),
    attachNarrative: ({ params, body }) =>
      attachNarrative(app, p('attachNarrative', params).id, b('attachNarrative', body).text),
    getReportFile: () => Promise.reject(new DitError('INTERNAL', 'binary route', {})),
    getHistory: ({ query }) => {
      const x = q('getHistory', query);
      return Promise.resolve(history(app, x.q, x.limit, x.cursor));
    },
    getRegistryCards: () => Promise.resolve(app.registryCards()),
    getRegistryDrives: () => app.registryDrives(),
    eject: ({ body }) => {
      const x = b('eject', body);
      return eject(app, x.volumeKey, x.allowUnverified);
    },
    listTemplates: () => Promise.resolve({ templates: app.templates() }),
    putTemplate: ({ params, body }) =>
      Promise.resolve(app.putTemplate(p('putTemplate', params).id, b('putTemplate', body))),
    getThumbnail: () => Promise.reject(new DitError('INTERNAL', 'binary route', {})),
  };
}

/** Fastify on 127.0.0.1: every route of `API_ROUTES`, the event WebSocket and the built web UI. */
export async function startApiServer(opts: ApiServerOptions): Promise<FastifyInstance> {
  const { app, token, port } = opts;
  const webDir = opts.webDir ?? process.env.DIT_WEB_DIR ?? defaultWebDir();
  const allowedHosts = new Set([`127.0.0.1:${String(port)}`, `localhost:${String(port)}`]);
  const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
  const server = Fastify({
    logger: false,
    bodyLimit: 4 * 1024 * 1024,
    forceCloseConnections: true,
  });
  // Upgraded (WebSocket) sockets are not tracked by forceCloseConnections: destroy them on shutdown.
  const upgraded = new Set<Duplex>();
  server.server.on('upgrade', (_req: unknown, socket: Duplex) => {
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
  });
  server.addHook('preClose', (done) => {
    for (const s of upgraded) s.destroy();
    done();
  });

  server.setErrorHandler((err, _req, reply) => {
    if (isDitError(err)) {
      sendError(reply, STATUS[err.code] ?? 500, err.code, err.message, { ...err.details });
      return;
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode !== undefined && e.statusCode >= 400 && e.statusCode < 500) {
      sendError(reply, e.statusCode, 'INVALID_INPUT', e.message ?? 'Bad request');
      return;
    }
    app.logger.error({ err: e.message }, 'unhandled API error');
    sendError(reply, 500, 'INTERNAL', e.message ?? 'Internal error');
  });

  // DNS-rebinding / CSRF guard: only localhost hosts and origins; then bearer auth on /api.
  server.addHook('onRequest', (req: FastifyRequest, reply: FastifyReply, done: () => void) => {
    const host = (req.headers.host ?? '').toLowerCase();
    const origin = req.headers.origin;
    if (
      !allowedHosts.has(host) ||
      (origin !== undefined && !allowedOrigins.has(origin.toLowerCase()))
    ) {
      sendError(
        reply,
        403,
        'UNAUTHORIZED',
        'Requests are only accepted from this computer (localhost)',
      );
      return;
    }
    const url = req.url.split('?')[0] ?? '';
    if (url.startsWith('/api/') || url === '/api') {
      let presented = '';
      if (url === EVENTS_PATH) {
        const protos = (req.headers['sec-websocket-protocol'] ?? '')
          .split(',')
          .map((s) => s.trim());
        presented =
          protos
            .find((s) => s.startsWith(EVENTS_BEARER_PREFIX))
            ?.slice(EVENTS_BEARER_PREFIX.length) ?? '';
      } else {
        const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
        presented = m?.[1] ?? '';
      }
      if (!sameToken(presented, token)) {
        sendError(reply, 401, 'UNAUTHORIZED', 'Missing or invalid API token');
        return;
      }
    }
    done();
  });

  await server.register(fastifyWebsocket, {
    options: {
      handleProtocols: (protocols: Set<string>) =>
        protocols.has(EVENTS_PROTOCOL) ? EVENTS_PROTOCOL : false,
    },
  });

  const impl = handlers(app);
  for (const [name, route] of Object.entries(API_ROUTES) as [
    ApiRouteName,
    (typeof API_ROUTES)[ApiRouteName],
  ][]) {
    server.route({
      method: route.method,
      url: route.path,
      handler: async (req, reply) => {
        const parse = (
          schema: z.ZodTypeAny | undefined,
          value: unknown,
          where: string,
        ): unknown => {
          if (schema === undefined) return value;
          const r = schema.safeParse(value ?? (where === 'body' ? {} : value));
          if (!r.success)
            throw new DitError(
              'INVALID_INPUT',
              `Invalid ${where}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`,
              {
                issues: r.error.issues,
              },
            );
          return r.data;
        };
        const def = route as { params?: z.ZodTypeAny; query?: z.ZodTypeAny; body?: z.ZodTypeAny };
        const params = parse(def.params, req.params, 'params') as Record<string, string>;
        const query = parse(def.query, req.query, 'query') as Record<string, unknown>;
        const body = parse(def.body, req.body, 'body');
        reply.header('cache-control', 'no-store');
        if (name === 'getThumbnail') {
          const buf = await app.thumbnail(params.id ?? '');
          return reply
            .header('cache-control', 'private, max-age=86400')
            .type('image/jpeg')
            .send(buf);
        }
        if (name === 'getReportFile') {
          const f = await reportFile(
            app,
            params.id ?? '',
            (params.kind ?? 'json') as 'html' | 'pdf' | 'json',
          );
          return reply.type(f.type).send(f.body);
        }
        const out = await impl[name]({ params, query, body });
        if (route.response === 'binary') return reply.send(out);
        const checked = route.response.safeParse(out);
        if (!checked.success) {
          app.logger.error(
            { route: name, issues: checked.error.issues.slice(0, 5) },
            'response violates the API contract',
          );
          throw new DitError('INTERNAL', `Response of ${name} violates the API contract`, {
            issues: checked.error.issues.slice(0, 10),
          });
        }
        return reply.send(out);
      },
    });
  }

  server.post('/api/shutdown', (_req, reply) => {
    void reply.send({ stopping: true });
    if (opts.onShutdown) setTimeout(opts.onShutdown, 50);
  });

  server.get(EVENTS_PATH, { websocket: true }, (socket) => {
    let seq = 0;
    const send = (e: AppEvent): void => {
      const msg = { ...e, seq: seq++, at: app.now() };
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };
    send({ type: 'hello', serverVersion: app.version, protocol: 1 });
    for (const r of app.jobs.values()) {
      if (r.job.state === 'running' || r.job.state === 'paused' || r.job.state === 'interrupted')
        send({ type: 'job.progress', snapshot: r.model.snapshot(true, app.clock.nowMs()) });
    }
    const listener = (e: AppEvent): void => {
      send(e);
    };
    app.events.on('event', listener);
    socket.on('close', () => {
      app.events.off('event', listener);
    });
    socket.on('message', () => undefined); // server → client only
  });

  // Built web UI: static assets, and index.html (SPA fallback) with the token injected.
  const indexHtml = (): string | null => {
    try {
      const html = fs.readFileSync(nodePath.join(webDir, 'index.html'), 'utf8');
      const inject = `<script>window.${TOKEN_GLOBAL}=${JSON.stringify(token)};</script>`;
      return html.includes('</head>') ? html.replace('</head>', `${inject}</head>`) : inject + html;
    } catch {
      return null;
    }
  };
  server.setNotFoundHandler((req, reply) => {
    const url = decodeURIComponent((req.url.split('?')[0] ?? '/').replace(/\+/g, ' '));
    if (url.startsWith('/api/')) {
      sendError(reply, 404, 'NOT_FOUND', `No route ${req.method} ${url}`);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(reply, 404, 'NOT_FOUND', 'Not found');
      return;
    }
    const root = nodePath.resolve(webDir);
    const file = nodePath.resolve(root, `.${url}`);
    if (
      url !== '/' &&
      file.startsWith(root + nodePath.sep) &&
      fs.existsSync(file) &&
      fs.statSync(file).isFile()
    ) {
      void reply
        .type(MIME[nodePath.extname(file).toLowerCase()] ?? 'application/octet-stream')
        .header(
          'cache-control',
          url.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        )
        .send(fs.createReadStream(file));
      return;
    }
    const html = indexHtml();
    void reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(
        html ??
          '<!doctype html><title>DIT Ingest</title><p>DIT Ingest engine is running, but the web UI is not built. Run <code>pnpm build</code>.</p>',
      );
  });

  await server.listen({ host: '127.0.0.1', port });
  return server;
}
