import type {
  FileProgress,
  Job,
  Notification,
  ProgressSnapshot,
  ServerEvent,
  SingleCopySummary,
  StatusResponse,
} from '@dit/shared';
import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ApiClient, ConnectionState, EventStream } from '../api/client.js';
import { RateWindow } from '../lib/eta.js';
import { mergeFiles } from '../lib/progress.js';

export interface LiveJob {
  snapshot: ProgressSnapshot;
  files: ReadonlyMap<string, FileProgress>;
}

export interface EngineState {
  connection: ConnectionState;
  status: StatusResponse | null;
  jobs: Readonly<Record<string, LiveJob>>;
  notifications: readonly Notification[];
  singleCopy: SingleCopySummary | null;
}

const MAX_NOTIFICATIONS = 50;

/**
 * Client mirror of engine state. The server is the source of truth: this store only applies what
 * the server sends, and drops rate history whenever the connection is lost.
 */
export class EngineStore {
  private state: EngineState = {
    connection: 'connecting',
    status: null,
    jobs: {},
    notifications: [],
    singleCopy: null,
  };
  private readonly listeners = new Set<() => void>();
  private readonly windows = new Map<string, RateWindow>();
  private disposeStream: (() => void) | null = null;

  constructor(
    private readonly api: ApiClient,
    private readonly events: EventStream,
  ) {}

  start(): void {
    if (this.disposeStream) return;
    this.disposeStream = this.events.connect({
      onState: (s) => {
        this.onConnection(s);
      },
      onEvent: (e) => {
        this.apply(e);
      },
    });
  }

  stop(): void {
    this.disposeStream?.();
    this.disposeStream = null;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): EngineState => this.state;

  rateWindow(jobId: string): RateWindow {
    let w = this.windows.get(jobId);
    if (!w) {
      w = new RateWindow();
      this.windows.set(jobId, w);
    }
    return w;
  }

  private set(patch: Partial<EngineState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  async refreshStatus(): Promise<void> {
    try {
      const status = await this.api.getStatus();
      this.set({ status, singleCopy: status.singleCopy });
    } catch {
      // Connection state already reflects the failure; keep the last known status.
    }
  }

  private onConnection(connection: ConnectionState): void {
    if (connection !== 'open') {
      // Never extrapolate: rate history is meaningless across a gap.
      for (const w of this.windows.values()) w.reset();
    }
    this.set({ connection });
    if (connection === 'open') void this.refreshStatus();
  }

  apply(e: ServerEvent): void {
    switch (e.type) {
      case 'hello':
        void this.refreshStatus();
        break;
      case 'job.progress': {
        const s = e.snapshot;
        const prev = this.state.jobs[s.jobId];
        if (prev && !s.full && s.seq <= prev.snapshot.seq) return; // stale / out of order
        const files = mergeFiles(prev?.files ?? new Map(), s);
        this.rateWindow(s.jobId).push(Date.parse(s.at), s.totals.bytesDone);
        this.set({ jobs: { ...this.state.jobs, [s.jobId]: { snapshot: s, files } } });
        break;
      }
      case 'job.state': {
        const job = this.state.jobs[e.jobId];
        if (job) {
          if (e.state !== 'running') this.rateWindow(e.jobId).reset();
          this.set({
            jobs: {
              ...this.state.jobs,
              [e.jobId]: { ...job, snapshot: { ...job.snapshot, state: e.state } },
            },
          });
        }
        void this.refreshStatus();
        break;
      }
      case 'single-copy':
        this.set({ singleCopy: e.summary });
        break;
      case 'notification':
        this.set({
          notifications: [e.notification, ...this.state.notifications].slice(0, MAX_NOTIFICATIONS),
        });
        break;
      case 'source.attached':
      case 'source.updated': {
        const st = this.state.status;
        if (!st) return;
        const key = e.source.volume.volumeKey;
        const others = st.sources.filter((s) => s.volume.volumeKey !== key);
        this.set({ status: { ...st, sources: [...others, e.source] } });
        break;
      }
      case 'destination.attached':
      case 'destination.updated': {
        const st = this.state.status;
        if (!st) return;
        const id = e.destination.driveId ?? e.destination.volume?.volumeKey;
        const others = st.destinations.filter((d) => (d.driveId ?? d.volume?.volumeKey) !== id);
        this.set({ status: { ...st, destinations: [...others, e.destination] } });
        break;
      }
      case 'device.detached': {
        const st = this.state.status;
        if (!st) return;
        this.set({
          status: {
            ...st,
            sources: st.sources.filter((s) => s.volume.volumeKey !== e.volumeKey),
            destinations: st.destinations.map((d) =>
              d.volume?.volumeKey === e.volumeKey ? { ...d, connected: false, volume: null } : d,
            ),
          },
        });
        break;
      }
      case 'plan.expired':
      case 'sync.status':
        // Views that show plans / sync re-fetch on their own; nothing cached here.
        break;
    }
  }

  /** Seeds a job fetched over HTTP (GET /api/jobs/:id) unless live events already track it. */
  seedJob(job: Job): void {
    if (this.state.jobs[job.jobId]) return;
    const s = job.progress;
    this.set({
      jobs: {
        ...this.state.jobs,
        [s.jobId]: { snapshot: s, files: mergeFiles(new Map(), { ...s, full: true }) },
      },
    });
  }

  dismissNotification(id: string): void {
    this.set({ notifications: this.state.notifications.filter((n) => n.id !== id) });
  }
}

export const EngineContext = createContext<EngineStore | null>(null);

export function useEngineStore(): EngineStore {
  const s = useContext(EngineContext);
  if (!s) throw new Error('EngineContext missing');
  return s;
}

export function useEngine(): EngineState {
  const store = useEngineStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}
