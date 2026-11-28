import { spawn } from 'node:child_process';
import fs from 'node:fs';
import nodePath from 'node:path';
import type {
  ApiPlan,
  ApiSessionReport,
  ApiSyncProposal,
  Destination,
  Job,
  Project,
  ProjectsResponse,
  Source,
  StatusResponse,
} from '@dit/shared';
import { ApiClient, CliError } from './client.js';

export interface Parsed {
  positionals: string[];
  values: Record<string, string | boolean | string[] | undefined>;
}

const str = (v: Parsed['values'][string]): string | undefined =>
  typeof v === 'string' ? v : undefined;
const list = (v: Parsed['values'][string]): string[] =>
  Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/**
 * Picks the sources of a plan. Explicit keys/labels win; otherwise the single attached source is used, and two
 * or more candidates are an `AMBIGUOUS_SOURCE` error listing them (Claude must ask the user which card).
 */
export function resolveSources(sources: readonly Source[], wanted: readonly string[]): string[] {
  const label = (s: Source): string =>
    s.card?.shortLabel ?? s.folderPath ?? s.volume.label ?? s.volume.volumeKey;
  if (wanted.length > 0) {
    return wanted.map((w) => {
      const hits = sources.filter(
        (s) =>
          s.volume.volumeKey === w ||
          s.card?.cardId === w ||
          s.folderPath === nodePath.resolve(w) ||
          label(s).toLowerCase() === w.toLowerCase() ||
          (s.volume.label ?? '').toLowerCase() === w.toLowerCase(),
      );
      const hit = hits[0];
      if (hit === undefined)
        throw new CliError('NOT_FOUND', `No attached source matches "${w}"`, { wanted: w });
      if (hits.length > 1)
        throw new CliError('AMBIGUOUS_SOURCE', `"${w}" matches several sources`, {
          candidates: hits.map((s) => ({
            volumeKey: s.volume.volumeKey,
            label: label(s),
            kind: s.sourceKind,
          })),
        });
      return hit.volume.volumeKey;
    });
  }
  const only = sources[0];
  if (only === undefined)
    throw new CliError(
      'NOT_FOUND',
      'No source attached: insert a card or `dit scan --folder <path>`',
    );
  if (sources.length > 1)
    throw new CliError('AMBIGUOUS_SOURCE', 'Several sources are attached; pick one with --source', {
      candidates: sources.map((s) => ({
        volumeKey: s.volume.volumeKey,
        label: label(s),
        kind: s.sourceKind,
        files: s.scan.fileCount,
        cameras: s.scan.cameras,
        firstCapture: s.scan.firstCaptureLocal,
      })),
    });
  return [only.volume.volumeKey];
}

function resolveProject(projects: Project[], w: string): Project {
  const hit =
    projects.find((p) => p.settings.projectId === w) ??
    projects.find((p) => p.folderName.toLowerCase() === w.toLowerCase()) ??
    projects.filter((p) => p.settings.name.toLowerCase() === w.toLowerCase()).at(-1);
  if (hit === undefined)
    throw new CliError('NOT_FOUND', `No project matches "${w}"`, { wanted: w });
  return hit;
}

function resolveDrive(dests: Destination[], w: string): Destination {
  const hit = dests.find((d) => d.driveId === w || d.name.toLowerCase() === w.toLowerCase());
  if (hit?.driveId == null)
    throw new CliError('NOT_FOUND', `No destination drive matches "${w}"`, { wanted: w });
  return hit;
}

async function waitJob(api: ApiClient, job: Job, timeoutMs = 24 * 3600_000): Promise<Job> {
  const deadline = Date.now() + timeoutMs;
  let j = job;
  while (
    !TERMINAL.has(j.state) &&
    j.state !== 'paused' &&
    j.state !== 'interrupted' &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, 500));
    j = await api.request<Job>('GET', `/api/jobs/${j.jobId}`);
  }
  return j;
}

function openUrl(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

function parseOffset(v: string): number {
  // "+02:00", "-0130", "120" (minutes)
  const m = /^([+-])?(\d{1,2}):?(\d{2})$/.exec(v);
  if (m) return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  const n = Number(v);
  if (Number.isInteger(n)) return n;
  throw new CliError('INVALID_INPUT', `Invalid offset "${v}" (use +02:00 or minutes)`);
}

export type CommandResult = unknown;

export async function runCommand(api: ApiClient, cmd: string, p: Parsed): Promise<CommandResult> {
  const [a1, a2] = p.positionals;
  const v = p.values;
  switch (cmd) {
    case 'status':
      return api.request<StatusResponse>('GET', '/api/status');
    case 'scan': {
      const body = {
        sources: list(v.source),
        folderPaths: list(v.folder).map((f) => nodePath.resolve(f)),
      };
      return api.request('POST', '/api/scan', {
        ...(body.sources.length > 0 ? { sources: body.sources } : {}),
        ...(body.folderPaths.length > 0 ? { folderPaths: body.folderPaths } : {}),
      });
    }
    case 'dest':
    case 'destinations': {
      if (a1 === 'add') {
        if (a2 === undefined)
          throw new CliError('INVALID_INPUT', 'Usage: dit dest add <path> [--name <name>]', {}, 2);
        const name = str(v.name);
        return api.request('POST', '/api/destinations', {
          path: nodePath.resolve(a2),
          ...(name ? { name } : {}),
        });
      }
      return api.request('GET', '/api/destinations');
    }
    case 'project':
    case 'projects': {
      if (a1 === 'create') {
        const name = str(v.name);
        const start = str(v.start);
        const zone = str(v.zone);
        if (!name || !start || !zone)
          throw new CliError(
            'INVALID_INPUT',
            'Usage: dit project create --name <n> --start YYYY-MM-DD --zone <IANA zone> [--template trip|event|project] [--end YYYY-MM-DD] [--camera-offset <cameraKey>=+02:00] [--month-label <label>] [--no-rename]',
            {},
            2,
          );
        const template = (str(v.template) ?? 'trip') as 'trip' | 'event' | 'project';
        return api.request('POST', '/api/projects', {
          template,
          templateId: `builtin-${template}`,
          name,
          startDate: start,
          ...(str(v.end) ? { endDate: str(v.end) } : {}),
          ...(str(v['month-label']) ? { monthLabel: str(v['month-label']) } : {}),
          zones: [{ zone, fromUtc: null }],
          cameraClocks: list(v['camera-offset']).map((x) => {
            const i = x.lastIndexOf('=');
            if (i <= 0)
              throw new CliError('INVALID_INPUT', `Invalid --camera-offset "${x}"`, {}, 2);
            return {
              cameraKey: x.slice(0, i),
              offsetMinutes: parseOffset(x.slice(i + 1)),
              source: 'user',
            };
          }),
          ...(v['no-rename'] === true ? { renameFiles: false } : {}),
        });
      }
      if (a1 === 'show' && a2 !== undefined) {
        const { projects } = await api.request<ProjectsResponse>('GET', '/api/projects');
        return resolveProject(projects, a2);
      }
      return api.request('GET', '/api/projects');
    }
    case 'plan': {
      if (a1 === 'show' && a2 !== undefined) return api.request('GET', `/api/plans/${a2}`);
      if (a1 === 'edit' && a2 !== undefined) {
        const edits = list(v['camera-offset']).map((x) => {
          const i = x.lastIndexOf('=');
          if (i <= 0) throw new CliError('INVALID_INPUT', `Invalid --camera-offset "${x}"`, {}, 2);
          return {
            op: 'set-camera-offset',
            cameraKey: x.slice(0, i),
            offsetMinutes: parseOffset(x.slice(i + 1)),
          };
        });
        if (edits.length === 0)
          throw new CliError(
            'INVALID_INPUT',
            'Usage: dit plan edit <plan-id> --camera-offset <cameraKey>=+03:00',
            {},
            2,
          );
        return api.request<ApiPlan>('PATCH', `/api/plans/${a2}`, { edits });
      }
      const projectArg = str(v.project);
      if (projectArg === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit plan --project <id|name> [--source <card>] [--dest <drive>]',
          {},
          2,
        );
      const { projects } = await api.request<ProjectsResponse>('GET', '/api/projects');
      const project = resolveProject(projects, projectArg);
      const status = await api.request<StatusResponse>('GET', '/api/status');
      const sources = resolveSources(status.sources, list(v.source));
      const usable = status.destinations.filter((d) => d.connected && d.driveId !== null);
      const dests =
        list(v.dest).length > 0 ? list(v.dest).map((d) => resolveDrive(usable, d)) : usable;
      if (dests.length === 0)
        throw new CliError(
          'NOT_FOUND',
          'No destination drive connected: `dit dest add <folder>` or connect a DIT drive',
        );
      return api.request<ApiPlan>('POST', '/api/plans', {
        projectId: project.settings.projectId,
        sources,
        destinations: dests.map((d) => d.driveId),
      });
    }
    case 'approve': {
      const hash = str(v.hash);
      if (a1 === undefined || hash === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit approve <plan-id> --hash <plan-hash>',
          {},
          2,
        );
      return api.request<ApiPlan>('POST', `/api/plans/${a1}/approve`, { planHash: hash });
    }
    case 'run': {
      if (a1 === undefined)
        throw new CliError('INVALID_INPUT', 'Usage: dit run <plan-id> [--wait]', {}, 2);
      const job = await api.request<Job>('POST', '/api/jobs', { planId: a1 });
      return v.wait === true ? waitJob(api, job) : job;
    }
    case 'job': {
      if (a1 === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit job <job-id> [--wait|--pause|--resume|--cancel]',
          {},
          2,
        );
      for (const act of ['pause', 'resume', 'cancel'] as const)
        if (v[act] === true) return api.request<Job>('POST', `/api/jobs/${a1}/${act}`, {});
      const job = await api.request<Job>('GET', `/api/jobs/${a1}`);
      return v.wait === true ? waitJob(api, job) : job;
    }
    case 'verify': {
      if (a1 === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit verify <drive|project> [--cold] [--wait]',
          {},
          2,
        );
      const { projects } = await api.request<ProjectsResponse>('GET', '/api/projects');
      let target: { kind: 'project'; projectId: string } | { kind: 'drive'; driveId: string };
      try {
        target = { kind: 'project', projectId: resolveProject(projects, a1).settings.projectId };
      } catch {
        const { destinations } = await api.request<{ destinations: Destination[] }>(
          'GET',
          '/api/destinations',
        );
        target = { kind: 'drive', driveId: resolveDrive(destinations, a1).driveId ?? '' };
      }
      const job = await api.request<Job>('POST', '/api/verify', {
        target,
        mode: v.cold === true ? 'cold' : 'standard',
      });
      return v.wait === true ? waitJob(api, job) : job;
    }
    case 'sync': {
      if (a1 === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit sync <project> [--approve <proposal-id> --hash <hash> --actions a,b]',
          {},
          2,
        );
      const approveId = str(v.approve);
      if (approveId !== undefined) {
        const hash = str(v.hash);
        const actions = (str(v.actions) ?? '').split(',').filter(Boolean);
        if (hash === undefined || actions.length === 0)
          throw new CliError(
            'INVALID_INPUT',
            'Approving a sync needs --hash <proposal-hash> and --actions <id,id,…>',
            {},
            2,
          );
        const job = await api.request<Job>('POST', `/api/sync/${approveId}/approve`, {
          proposalHash: hash,
          actionIds: actions,
        });
        return v.wait === true ? waitJob(api, job) : job;
      }
      const { projects } = await api.request<ProjectsResponse>('GET', '/api/projects');
      return api.request<ApiSyncProposal>('POST', '/api/sync', {
        projectId: resolveProject(projects, a1).settings.projectId,
      });
    }
    case 'rename': {
      // dit rename <project> --map <file.json>   → proposal (nothing touched)
      // dit rename approve <proposal-id> --hash <hash>
      if (a1 === 'approve') {
        const hash = str(v.hash);
        if (a2 === undefined || hash === undefined)
          throw new CliError(
            'INVALID_INPUT',
            'Usage: dit rename approve <proposal-id> --hash <proposal-hash>',
            {},
            2,
          );
        return api.request('POST', `/api/renames/${a2}/approve`, { proposalHash: hash });
      }
      const mapFile = str(v.map);
      if (a1 === undefined || mapFile === undefined)
        throw new CliError(
          'INVALID_INPUT',
          'Usage: dit rename <project> --map <file.json> [--drive <drive>]  (file: [{"from","to"}, …], paths relative to the project folder)',
          {},
          2,
        );
      const renames = JSON.parse(fs.readFileSync(mapFile, 'utf8')) as unknown;
      const { projects } = await api.request<ProjectsResponse>('GET', '/api/projects');
      return api.request('POST', '/api/renames', {
        projectId: resolveProject(projects, a1).settings.projectId,
        ...(str(v.drive) === undefined ? {} : { driveId: str(v.drive) }),
        renames,
      });
    }
    case 'report':
    case 'reports': {
      if (a1 === undefined || a1 === 'list') {
        const q = new URLSearchParams();
        const project = str(v.project);
        if (project) q.set('projectId', project);
        return api.request('GET', `/api/reports${q.size > 0 ? `?${q.toString()}` : ''}`);
      }
      const file = str(v['narrative-file']);
      if (file !== undefined) {
        const text = fs.readFileSync(file, 'utf8');
        return api.request<ApiSessionReport>('POST', `/api/reports/${a1}/narrative`, { text });
      }
      return api.request<ApiSessionReport>('GET', `/api/reports/${a1}`);
    }
    case 'history': {
      const q = new URLSearchParams();
      if (a1) q.set('q', p.positionals.join(' '));
      return api.request('GET', `/api/history${q.size > 0 ? `?${q.toString()}` : ''}`);
    }
    case 'registry':
      return api.request('GET', a1 === 'drives' ? '/api/registry/drives' : '/api/registry/cards');
    case 'eject': {
      if (a1 === undefined)
        throw new CliError('INVALID_INPUT', 'Usage: dit eject <card> [--allow-unverified]', {}, 2);
      const status = await api.request<StatusResponse>('GET', '/api/status');
      const [volumeKey] = resolveSources(status.sources, [a1]);
      return api.request('POST', '/api/eject', {
        volumeKey,
        allowUnverified: v['allow-unverified'] === true,
      });
    }
    case 'server': {
      if (a1 === 'stop') return { stopped: await api.stopServer() };
      if (a1 === 'status') return { running: await api.ping(), ...(api.info() ?? {}) };
      const info = await api.startServer();
      return { running: true, url: info.url, pid: info.pid };
    }
    case 'open': {
      const info = await api.startServer();
      openUrl(info.url);
      return { opened: info.url };
    }
    default:
      throw new CliError('INVALID_INPUT', `Unknown command "${cmd}". Run dit --help`, {}, 2);
  }
}
