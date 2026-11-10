import {
  API_ROUTES,
  type AddDestinationRequest,
  type AddDestinationResponse,
  ApiErrorSchema,
  buildPath,
  type ApiRouteName,
  type ApprovePlanRequest,
  type ApproveSyncRequest,
  type BuildPlanRequest,
  type CardsResponse,
  type CreateJobRequest,
  type CreateProjectRequest,
  type DestinationsResponse,
  type DrivesResponse,
  type EjectRequest,
  type EjectResponse,
  type HistoryQuery,
  type HistoryResponse,
  type Job,
  type JobAction,
  type PatchPlanRequest,
  type ApiPlan,
  type Project,
  type ProjectsResponse,
  type PutTemplateRequest,
  type ReportsResponse,
  type ScanRequest,
  type ScanResponse,
  type ServerEvent,
  type ApiSessionReport,
  type SourcesResponse,
  type StatusResponse,
  type ApiSyncProposal,
  type SyncRequest,
  type Template,
  type TemplatesResponse,
  type UpdateProjectRequest,
  type VerifyRequest,
} from '@dit/shared';

/** Typed facade over the HTTP contract (`API_ROUTES`). Implemented by the real client and the mock. */
export interface ApiClient {
  getStatus(): Promise<StatusResponse>;
  getSources(): Promise<SourcesResponse>;
  getDestinations(): Promise<DestinationsResponse>;
  /** Registers a folder (or drive root) as a destination; creates `_DIT/drive.json` when missing. */
  addDestination(body: AddDestinationRequest): Promise<AddDestinationResponse>;
  listProjects(): Promise<ProjectsResponse>;
  getProject(id: string): Promise<Project>;
  createProject(body: CreateProjectRequest): Promise<Project>;
  updateProject(id: string, body: UpdateProjectRequest): Promise<Project>;
  deleteProject(id: string): Promise<{ deleted: true }>;
  scan(body: ScanRequest): Promise<ScanResponse>;
  buildPlan(body: BuildPlanRequest): Promise<ApiPlan>;
  getPlan(id: string): Promise<ApiPlan>;
  editPlan(id: string, body: PatchPlanRequest): Promise<ApiPlan>;
  approvePlan(id: string, body: ApprovePlanRequest): Promise<ApiPlan>;
  createJob(body: CreateJobRequest): Promise<Job>;
  getJob(id: string): Promise<Job>;
  jobAction(id: string, action: JobAction): Promise<Job>;
  verify(body: VerifyRequest): Promise<Job>;
  proposeSync(body: SyncRequest): Promise<ApiSyncProposal>;
  approveSync(proposalId: string, body: ApproveSyncRequest): Promise<Job>;
  listReports(projectId?: string): Promise<ReportsResponse>;
  getReport(sessionId: string): Promise<ApiSessionReport>;
  getHistory(query: HistoryQuery): Promise<HistoryResponse>;
  getRegistryCards(): Promise<CardsResponse>;
  getRegistryDrives(): Promise<DrivesResponse>;
  eject(body: EjectRequest): Promise<EjectResponse>;
  listTemplates(): Promise<TemplatesResponse>;
  putTemplate(id: string, body: PutTemplateRequest): Promise<Template>;
  thumbnail(id: string): Promise<Blob>;
}

export type ConnectionState = 'connecting' | 'open' | 'closed';

export interface EventHandlers {
  onEvent(event: ServerEvent): void;
  onState(state: ConnectionState): void;
}

/** Server push channel. `connect` returns a disposer; implementations reconnect on their own. */
export interface EventStream {
  connect(handlers: EventHandlers): () => void;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

interface CallOptions {
  params?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class HttpApiClient implements ApiClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl = '',
  ) {}

  private async send(name: ApiRouteName, opts: CallOptions): Promise<Response> {
    const route = API_ROUTES[name];
    let url = this.baseUrl + buildPath(route.path, opts.params);
    if (opts.query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.query))
        if (v !== undefined && v !== '') qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    const init: RequestInit = { method: route.method, headers };
    if (route.method !== 'GET' && route.method !== 'DELETE') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body ?? {});
    }
    const res = await fetch(url, init);
    if (!res.ok) {
      const payload: unknown = await res.json().catch(() => null);
      const parsed = ApiErrorSchema.safeParse(payload);
      if (parsed.success) {
        const e = parsed.data.error;
        throw new ApiRequestError(res.status, e.code, e.message, e.details ?? {});
      }
      throw new ApiRequestError(
        res.status,
        res.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL',
        res.statusText,
      );
    }
    return res;
  }

  /** JSON call whose response is validated against the contract schema. */
  private async call<T>(name: ApiRouteName, opts: CallOptions = {}): Promise<T> {
    const route = API_ROUTES[name];
    const res = await this.send(name, opts);
    const json: unknown = await res.json();
    if (route.response === 'binary') throw new Error(`${name} is binary`);
    return route.response.parse(json) as T;
  }

  getStatus = () => this.call<StatusResponse>('getStatus');
  getSources = () => this.call<SourcesResponse>('getSources');
  getDestinations = () => this.call<DestinationsResponse>('getDestinations');
  addDestination = (body: AddDestinationRequest) =>
    this.call<AddDestinationResponse>('addDestination', { body });
  listProjects = () => this.call<ProjectsResponse>('listProjects');
  getProject = (id: string) => this.call<Project>('getProject', { params: { id } });
  createProject = (body: CreateProjectRequest) => this.call<Project>('createProject', { body });
  updateProject = (id: string, body: UpdateProjectRequest) =>
    this.call<Project>('updateProject', { params: { id }, body });
  deleteProject = (id: string) => this.call<{ deleted: true }>('deleteProject', { params: { id } });
  scan = (body: ScanRequest) => this.call<ScanResponse>('scan', { body });
  buildPlan = (body: BuildPlanRequest) => this.call<ApiPlan>('buildPlan', { body });
  getPlan = (id: string) => this.call<ApiPlan>('getPlan', { params: { id } });
  editPlan = (id: string, body: PatchPlanRequest) =>
    this.call<ApiPlan>('editPlan', { params: { id }, body });
  approvePlan = (id: string, body: ApprovePlanRequest) =>
    this.call<ApiPlan>('approvePlan', { params: { id }, body });
  createJob = (body: CreateJobRequest) => this.call<Job>('createJob', { body });
  getJob = (id: string) => this.call<Job>('getJob', { params: { id } });
  jobAction = (id: string, action: JobAction) => {
    const name = action === 'pause' ? 'pauseJob' : action === 'resume' ? 'resumeJob' : 'cancelJob';
    return this.call<Job>(name, { params: { id }, body: {} });
  };
  verify = (body: VerifyRequest) => this.call<Job>('verify', { body });
  proposeSync = (body: SyncRequest) => this.call<ApiSyncProposal>('proposeSync', { body });
  approveSync = (id: string, body: ApproveSyncRequest) =>
    this.call<Job>('approveSync', { params: { id }, body });
  listReports = (projectId?: string) =>
    this.call<ReportsResponse>('listReports', { query: { projectId } });
  getReport = (id: string) => this.call<ApiSessionReport>('getReport', { params: { id } });
  getHistory = (query: HistoryQuery) =>
    this.call<HistoryResponse>('getHistory', {
      query: { q: query.q, limit: query.limit, cursor: query.cursor },
    });
  getRegistryCards = () => this.call<CardsResponse>('getRegistryCards');
  getRegistryDrives = () => this.call<DrivesResponse>('getRegistryDrives');
  eject = (body: EjectRequest) => this.call<EjectResponse>('eject', { body });
  listTemplates = () => this.call<TemplatesResponse>('listTemplates');
  putTemplate = (id: string, body: PutTemplateRequest) =>
    this.call<Template>('putTemplate', { params: { id }, body });
  thumbnail = async (id: string) => (await this.send('getThumbnail', { params: { id } })).blob();
}
