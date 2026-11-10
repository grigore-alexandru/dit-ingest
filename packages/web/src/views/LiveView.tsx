import type { DeviceKind, JobAction } from '@dit/shared';
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../api/index.js';
import { errorText, ErrorNote } from '../components/common.js';
import { FileList } from '../components/FileList.js';
import {
  Schematic,
  type SchematicDestination,
  type SchematicSource,
} from '../components/Schematic.js';
import { StatusBar } from '../components/StatusBar.js';
import { formatBytes, formatIso } from '../lib/format.js';
import { statusBarModel } from '../lib/progress.js';
import { useEngine, useEngineStore, type LiveJob } from '../state/engine.js';

/** Default job: the most recently created active job, else the most recent one. */
export function pickJob(
  jobs: Readonly<Record<string, LiveJob>>,
  createdAt: ReadonlyMap<string, string>,
): LiveJob | null {
  const list = Object.values(jobs);
  const active = list.filter((j) =>
    ['running', 'paused', 'interrupted'].includes(j.snapshot.state),
  );
  const pool = active.length ? active : list;
  const created = (j: LiveJob) => createdAt.get(j.snapshot.jobId) ?? '';
  return [...pool].sort((a, b) => created(b).localeCompare(created(a)))[0] ?? null;
}

export function LiveView() {
  const engine = useEngine();
  const store = useEngineStore();
  const api = useApi();
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jobChoice, setJobChoice] = useState<string | null>(null);
  const { status, connection } = engine;
  const connected = connection === 'open';

  // Jobs known from /api/status but not yet streamed (e.g. completed before this page loaded).
  useEffect(() => {
    if (!status || !connected) return;
    const latest = [...status.jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (latest && !(latest.jobId in engine.jobs)) {
      api.getJob(latest.jobId).then(
        (j) => {
          store.seedJob(j);
        },
        () => undefined,
      );
    }
  }, [status, connected, engine.jobs, api, store]);

  const titles = new Map<string, string>((status?.jobs ?? []).map((j) => [j.jobId, j.title]));
  const createdAt = new Map((status?.jobs ?? []).map((j) => [j.jobId, j.createdAt]));
  const job =
    (jobChoice !== null ? engine.jobs[jobChoice] : undefined) ?? pickJob(engine.jobs, createdAt);
  const jobIds = Object.keys(engine.jobs);
  const snap = job?.snapshot ?? null;
  const live = connected && snap?.state === 'running';

  const sources: SchematicSource[] = useMemo(() => {
    const all = status?.sources ?? [];
    const kindOf = (vk: string): DeviceKind =>
      all.find((s) => s.volume.volumeKey === vk)?.volume.kind ?? 'unknown';
    if (snap) {
      return snap.sources.map((p) => {
        const s = all.find((x) => x.volume.volumeKey === p.volumeKey);
        return {
          volumeKey: p.volumeKey,
          title: p.label,
          subtitle: s
            ? [s.scan.cameras.join(', '), s.readerName ?? s.folderPath].filter(Boolean).join(' · ')
            : p.volumeKey,
          kind: kindOf(p.volumeKey),
          progress: p,
        };
      });
    }
    return all.map((s) => ({
      volumeKey: s.volume.volumeKey,
      title: s.card?.shortLabel ?? s.folderPath ?? s.volume.label ?? s.volume.volumeKey,
      subtitle: `${s.scan.cameras.join(', ')} · ${formatBytes(s.scan.totalBytes)}`,
      kind: s.volume.kind,
      progress: null,
    }));
  }, [snap, status]);

  const destinations: SchematicDestination[] = useMemo(() => {
    const all = status?.destinations ?? [];
    const sub = (driveId: string) => {
      const d = all.find((x) => x.driveId === driveId);
      return d?.volume
        ? `${d.volume.fsType.toUpperCase()} · ${formatBytes(d.volume.freeBytes)} free`
        : 'not connected';
    };
    if (snap) {
      return snap.destinations.map((p) => ({
        key: p.driveId,
        title: p.name,
        subtitle: `${sub(p.driveId)} · ${p.state}`,
        kind: all.find((x) => x.driveId === p.driveId)?.volume?.kind ?? 'unknown',
        progress: p,
      }));
    }
    return all
      .filter((d) => d.connected)
      .map((d) => ({
        key: d.driveId ?? d.name,
        title: d.name,
        subtitle: sub(d.driveId ?? ''),
        kind: d.volume?.kind ?? 'unknown',
        progress: null,
      }));
  }, [snap, status]);

  const destNames = useMemo(
    () => Object.fromEntries((snap?.destinations ?? []).map((d) => [d.driveId, d.name])),
    [snap],
  );

  const act = (a: JobAction) => {
    if (!snap) return;
    setBusy(true);
    api
      .jobAction(snap.jobId, a)
      .then(
        () => {
          setActionError(null);
        },
        (e: unknown) => {
          setActionError(errorText(e));
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div className="live">
      <div className="live-top">
        <div className="schematic-wrap">
          <div className="page" style={{ paddingBottom: 0 }}>
            <div className="page-head">
              <h1>{snap ? 'Live offload' : 'Devices'}</h1>
              {snap && jobIds.length > 1 ? (
                <select
                  className="input"
                  aria-label="Job"
                  value={snap.jobId}
                  onChange={(e) => {
                    setJobChoice(e.target.value);
                  }}
                >
                  {jobIds.map((id) => (
                    <option key={id} value={id}>
                      {titles.get(id) ?? id.slice(0, 8)} · {engine.jobs[id]?.snapshot.state}
                    </option>
                  ))}
                </select>
              ) : (
                snap && <span className="muted">{titles.get(snap.jobId)}</span>
              )}
              <span className="spacer" />
              {snap && <span className="faint mono">updated {formatIso(snap.at)}</span>}
            </div>
            <ErrorNote error={actionError} />
            {!snap && sources.length + destinations.length > 0 && (
              <p className="muted">
                No job running. Start one from <a href="#/ingest">Ingest</a>.
              </p>
            )}
          </div>
          <div className={connected ? '' : 'stale'}>
            <Schematic sources={sources} destinations={destinations} snapshot={snap} live={live} />
          </div>
          {!connected && (
            <div className="overlay">
              <div role="alert" data-testid="disconnected">
                <h3>Engine disconnected</h3>
                <p className="muted" style={{ margin: '6px 0 0' }}>
                  {connection === 'connecting' ? 'Reconnecting…' : 'Waiting for the engine.'} Values
                  shown are the last ones received{snap ? ` (${formatIso(snap.at)})` : ''} and are
                  not updating. Copying continues in the engine if it is still running.
                </p>
              </div>
            </div>
          )}
        </div>
        <aside className={connected ? 'side' : 'side stale'}>
          {job && <FileList files={job.files} destNames={destNames} />}
        </aside>
      </div>
      {snap && (
        <div className={connected ? '' : 'stale'}>
          <StatusBar
            model={statusBarModel(snap, store.rateWindow(snap.jobId), connected)}
            state={snap.state}
            onAction={act}
            disabled={busy || !connected}
          />
        </div>
      )}
    </div>
  );
}
