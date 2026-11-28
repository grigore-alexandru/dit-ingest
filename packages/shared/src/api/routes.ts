import { z } from 'zod';
import {
  EmptySchema,
  JobIdSchema,
  PlanIdSchema,
  ProjectIdSchema,
  SessionIdSchema,
  ThumbnailIdSchema,
} from './common.js';
import {
  AddDestinationRequestSchema,
  AddDestinationResponseSchema,
  DestinationsResponseSchema,
  EjectRequestSchema,
  EjectResponseSchema,
  ScanRequestSchema,
  ScanResponseSchema,
  SourcesResponseSchema,
  StatusResponseSchema,
} from './devices.js';
import { CreateJobRequestSchema, JobSchema, VerifyRequestSchema } from './jobs.js';
import {
  ApprovePlanRequestSchema,
  BuildPlanRequestSchema,
  PatchPlanRequestSchema,
  PlanSchema,
} from './plans.js';
import {
  CreateProjectRequestSchema,
  DeleteProjectResponseSchema,
  ProjectSchema,
  ProjectsResponseSchema,
  PutTemplateRequestSchema,
  TemplateSchema,
  TemplatesResponseSchema,
  UpdateProjectRequestSchema,
} from './projects.js';
import {
  AttachNarrativeRequestSchema,
  CardsResponseSchema,
  DrivesResponseSchema,
  HistoryQuerySchema,
  HistoryResponseSchema,
  ReportsQuerySchema,
  ReportFileParamsSchema,
  ReportsResponseSchema,
  SessionReportSchema,
} from './reports.js';
import {
  ApproveRenameRequestSchema,
  RenameProposalSchema,
  RenameRequestSchema,
  RenameResultSchema,
} from './renames.js';
import { ApproveSyncRequestSchema, SyncProposalSchema, SyncRequestSchema } from './sync.js';

/**
 * HTTP API contract. Every request carries `Authorization: Bearer <token>`; the server injects the
 * token into the served index.html as `window.__DIT_TOKEN__` and answers 401 `UNAUTHORIZED` otherwise.
 * Bodies are JSON (`Content-Type: application/json`); errors use `ApiErrorSchema`.
 * The server binds to 127.0.0.1 only.
 */
export const AUTH_HEADER = 'authorization';
export const TOKEN_GLOBAL = '__DIT_TOKEN__';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteDef {
  method: HttpMethod;
  /** Express-style path; `:name` segments are described by `params`. */
  path: string;
  params?: z.ZodTypeAny;
  query?: z.ZodTypeAny;
  body?: z.ZodTypeAny;
  /** `'binary'` = non-JSON payload (image/jpeg for thumbnails). */
  response: z.ZodTypeAny | 'binary';
  /** Matching CLI command (CLI maps 1:1 onto the API). */
  cli?: string;
}

const idParam = <S extends z.ZodTypeAny>(id: S) => z.object({ id });

export const API_ROUTES = {
  getStatus: {
    method: 'GET',
    path: '/api/status',
    response: StatusResponseSchema,
    cli: 'dit status',
  },
  getSources: { method: 'GET', path: '/api/sources', response: SourcesResponseSchema },
  getDestinations: {
    method: 'GET',
    path: '/api/destinations',
    response: DestinationsResponseSchema,
  },
  addDestination: {
    method: 'POST',
    path: '/api/destinations',
    body: AddDestinationRequestSchema,
    response: AddDestinationResponseSchema,
    cli: 'dit dest add',
  },

  listProjects: { method: 'GET', path: '/api/projects', response: ProjectsResponseSchema },
  getProject: {
    method: 'GET',
    path: '/api/projects/:id',
    params: idParam(ProjectIdSchema),
    response: ProjectSchema,
  },
  createProject: {
    method: 'POST',
    path: '/api/projects',
    body: CreateProjectRequestSchema,
    response: ProjectSchema,
  },
  updateProject: {
    method: 'PUT',
    path: '/api/projects/:id',
    params: idParam(ProjectIdSchema),
    body: UpdateProjectRequestSchema,
    response: ProjectSchema,
  },
  deleteProject: {
    method: 'DELETE',
    path: '/api/projects/:id',
    params: idParam(ProjectIdSchema),
    response: DeleteProjectResponseSchema,
  },

  scan: {
    method: 'POST',
    path: '/api/scan',
    body: ScanRequestSchema,
    response: ScanResponseSchema,
    cli: 'dit scan',
  },

  buildPlan: {
    method: 'POST',
    path: '/api/plans',
    body: BuildPlanRequestSchema,
    response: PlanSchema,
    cli: 'dit plan',
  },
  getPlan: {
    method: 'GET',
    path: '/api/plans/:id',
    params: idParam(PlanIdSchema),
    response: PlanSchema,
  },
  editPlan: {
    method: 'PATCH',
    path: '/api/plans/:id',
    params: idParam(PlanIdSchema),
    body: PatchPlanRequestSchema,
    response: PlanSchema,
  },
  approvePlan: {
    method: 'POST',
    path: '/api/plans/:id/approve',
    params: idParam(PlanIdSchema),
    body: ApprovePlanRequestSchema,
    response: PlanSchema,
    cli: 'dit approve',
  },

  createJob: {
    method: 'POST',
    path: '/api/jobs',
    body: CreateJobRequestSchema,
    response: JobSchema,
    cli: 'dit run',
  },
  getJob: {
    method: 'GET',
    path: '/api/jobs/:id',
    params: idParam(JobIdSchema),
    response: JobSchema,
  },
  pauseJob: {
    method: 'POST',
    path: '/api/jobs/:id/pause',
    params: idParam(JobIdSchema),
    body: EmptySchema,
    response: JobSchema,
  },
  resumeJob: {
    method: 'POST',
    path: '/api/jobs/:id/resume',
    params: idParam(JobIdSchema),
    body: EmptySchema,
    response: JobSchema,
  },
  cancelJob: {
    method: 'POST',
    path: '/api/jobs/:id/cancel',
    params: idParam(JobIdSchema),
    body: EmptySchema,
    response: JobSchema,
  },

  verify: {
    method: 'POST',
    path: '/api/verify',
    body: VerifyRequestSchema,
    response: JobSchema,
    cli: 'dit verify',
  },

  proposeSync: {
    method: 'POST',
    path: '/api/sync',
    body: SyncRequestSchema,
    response: SyncProposalSchema,
    cli: 'dit sync',
  },
  approveSync: {
    method: 'POST',
    path: '/api/sync/:id/approve',
    params: idParam(z.string().min(1)),
    body: ApproveSyncRequestSchema,
    response: JobSchema,
  },

  proposeRename: {
    method: 'POST',
    path: '/api/renames',
    body: RenameRequestSchema,
    response: RenameProposalSchema,
    cli: 'dit rename',
  },
  approveRename: {
    method: 'POST',
    path: '/api/renames/:id/approve',
    params: idParam(z.string().min(1)),
    body: ApproveRenameRequestSchema,
    response: RenameResultSchema,
  },

  listReports: {
    method: 'GET',
    path: '/api/reports',
    query: ReportsQuerySchema,
    response: ReportsResponseSchema,
  },
  getReport: {
    method: 'GET',
    path: '/api/reports/:id',
    params: idParam(SessionIdSchema),
    response: SessionReportSchema,
    cli: 'dit report',
  },
  attachNarrative: {
    method: 'POST',
    path: '/api/reports/:id/narrative',
    params: idParam(SessionIdSchema),
    body: AttachNarrativeRequestSchema,
    response: SessionReportSchema,
    cli: 'dit report --narrative-file',
  },
  /** Rendered report file (text/html, application/pdf, application/json). */
  getReportFile: {
    method: 'GET',
    path: '/api/reports/:id/files/:kind',
    params: ReportFileParamsSchema,
    response: 'binary',
  },
  getHistory: {
    method: 'GET',
    path: '/api/history',
    query: HistoryQuerySchema,
    response: HistoryResponseSchema,
  },

  getRegistryCards: { method: 'GET', path: '/api/registry/cards', response: CardsResponseSchema },
  getRegistryDrives: {
    method: 'GET',
    path: '/api/registry/drives',
    response: DrivesResponseSchema,
  },

  eject: {
    method: 'POST',
    path: '/api/eject',
    body: EjectRequestSchema,
    response: EjectResponseSchema,
    cli: 'dit eject',
  },

  listTemplates: { method: 'GET', path: '/api/templates', response: TemplatesResponseSchema },
  putTemplate: {
    method: 'PUT',
    path: '/api/templates/:id',
    params: idParam(z.string().min(1)),
    body: PutTemplateRequestSchema,
    response: TemplateSchema,
  },

  /** image/jpeg (embedded RAW preview / video frame), `Cache-Control: private, max-age=86400`. */
  getThumbnail: {
    method: 'GET',
    path: '/api/thumbnails/:id',
    params: idParam(ThumbnailIdSchema),
    response: 'binary',
  },
} as const satisfies Record<string, RouteDef>;

export type ApiRouteName = keyof typeof API_ROUTES;

/** WebSocket endpoint (see events.ts for auth and the message union). */
export const EVENTS_PATH = '/api/events';

/** Substitutes `:name` segments; values are URI-encoded. */
export function buildPath(path: string, params: Record<string, string> = {}): string {
  return path.replace(/:([A-Za-z]+)/g, (_m, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`Missing path param "${key}" for ${path}`);
    return encodeURIComponent(value);
  });
}
