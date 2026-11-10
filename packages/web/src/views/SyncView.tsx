import type { ApiSyncAction } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { errorText, ErrorNote, Loading, useAsync } from '../components/common.js';
import { formatBytes, formatCount, formatIso } from '../lib/format.js';
import { navigate } from '../lib/router.js';

const STATUS_LABEL = {
  'in-sync': 'in sync',
  behind: 'behind',
  divergent: 'divergent',
  missing: 'missing',
} as const;
const DESTRUCTIVE = new Set<ApiSyncAction['kind']>(['delete', 'conflict']);

export function SyncView() {
  const api = useApi();
  const projects = useAsync(() => api.listProjects(), [api]);
  const [projectChoice, setProjectId] = useState('');
  const list = projects.data?.projects ?? [];
  const projectId = projectChoice || (list[0]?.settings.projectId ?? '');
  return (
    <div className="page">
      <div className="page-head">
        <h1>Sync</h1>
        <span className="muted">
          Three-way compare of replicas by hash. Nothing is deleted automatically; deletions go to
          quarantine (30 days) only when you approve them.
        </span>
        <span className="spacer" />
        <select
          className="input"
          aria-label="Project"
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
          }}
        >
          {list.map((p) => (
            <option key={p.settings.projectId} value={p.settings.projectId}>
              {p.folderName}
            </option>
          ))}
        </select>
      </div>
      <ErrorNote error={projects.error} />
      {projectId ? <ProposalPanel key={projectId} projectId={projectId} /> : <Loading />}
    </div>
  );
}

function ProposalPanel({ projectId }: { projectId: string }) {
  const api = useApi();
  const state = useAsync(() => api.proposeSync({ projectId }), [api, projectId]);
  const proposal = state.data;
  const [selection, setSelected] = useState<Set<string> | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const selected =
    selection ??
    new Set(proposal?.actions.filter((a) => a.selectedByDefault).map((a) => a.actionId) ?? []);

  const toggle = (id: string) => {
    const n = new Set(selected);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    setSelected(n);
  };
  const name = (id: string | null) => proposal?.replicas.find((r) => r.driveId === id)?.name ?? '—';
  const unresolved =
    proposal?.actions.filter(
      (a) => a.kind === 'conflict' && selected.has(a.actionId) && !resolutions[a.actionId],
    ) ?? [];

  const approve = () => {
    if (!proposal) return;
    setBusy(true);
    api
      .approveSync(proposal.proposalId, {
        proposalHash: proposal.proposalHash,
        actionIds: [...selected],
        conflictResolutions: resolutions,
      })
      .then(
        () => {
          navigate('/live');
        },
        (e: unknown) => {
          setError(errorText(e));
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <>
      <ErrorNote error={error ?? state.error} />
      {!proposal ? (
        <Loading />
      ) : (
        <div className="stack">
          {proposal.pendingReason && (
            <div className="banner banner-inverse" style={{ borderRadius: 4 }}>
              {proposal.pendingReason}
            </div>
          )}
          <div className="grid-3">
            {proposal.replicas.map((r) => (
              <div className="panel" key={r.driveId}>
                <div className="panel-head">
                  <h3>{r.name}</h3>
                  <span className="tag">{r.role}</span>
                  <span className="spacer" />
                  <span
                    className={r.status === 'in-sync' ? 'tag tag-solid' : 'tag tag-outline-accent'}
                  >
                    {STATUS_LABEL[r.status]}
                  </span>
                </div>
                <dl className="panel-body kv num" style={{ fontSize: 12 }}>
                  <dt>Files</dt>
                  <dd>
                    {formatCount(r.files)} · {formatBytes(r.bytes)}
                  </dd>
                  <dt>Last synced</dt>
                  <dd>{formatIso(r.lastSyncedAt)}</dd>
                  <dt>Connected</dt>
                  <dd>{r.connected ? 'yes' : 'no'}</dd>
                </dl>
              </div>
            ))}
          </div>
          <section className="panel">
            <div className="panel-head">
              <h2>Proposed actions · {proposal.actions.length}</h2>
              <span className="spacer" />
              <span className="mono faint">sha256 {proposal.proposalHash.slice(0, 12)}…</span>
            </div>
            {proposal.actions.length === 0 ? (
              <div className="empty">Nothing to do</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th />
                    <th>Action</th>
                    <th>Path</th>
                    <th>From → to</th>
                    <th className="r">Size</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {proposal.actions.map((a) => (
                    <tr key={a.actionId}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${a.kind} ${a.path}`}
                          checked={selected.has(a.actionId)}
                          disabled={a.kind === 'postpone'}
                          onChange={() => {
                            toggle(a.actionId);
                          }}
                        />
                      </td>
                      <td>
                        <span
                          className={DESTRUCTIVE.has(a.kind) ? 'tag tag-outline-accent' : 'tag'}
                        >
                          {a.kind}
                        </span>
                      </td>
                      <td className="mono" style={{ fontSize: 11.5 }}>
                        {a.path}
                        {a.newPath && <div className="faint">→ {a.newPath}</div>}
                      </td>
                      <td className="muted">
                        {a.kind === 'conflict' ? (
                          <select
                            className="input"
                            style={{ height: 24 }}
                            aria-label="Keep as current"
                            value={resolutions[a.actionId] ?? ''}
                            onChange={(e) => {
                              setResolutions({ ...resolutions, [a.actionId]: e.target.value });
                            }}
                          >
                            <option value="">Keep current from…</option>
                            {(a.conflictChoices ?? []).map((d) => (
                              <option key={d} value={d}>
                                {name(d)}
                              </option>
                            ))}
                          </select>
                        ) : (
                          `${name(a.fromDriveId)} → ${name(a.toDriveId)}`
                        )}
                      </td>
                      <td className="r num">{formatBytes(a.sizeBytes)}</td>
                      <td className="muted">{a.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          <div className="approve-bar">
            <div style={{ flex: 1 }}>
              {unresolved.length > 0 ? (
                <span className="accent">
                  Choose which version stays current for {unresolved.length} conflict(s).
                </span>
              ) : (
                <span className="muted">
                  {selected.size} action(s) selected. Copies are verified; moves never re-copy.
                </span>
              )}
            </div>
            <button
              className="btn btn-primary"
              disabled={
                busy ||
                selected.size === 0 ||
                unresolved.length > 0 ||
                proposal.pendingReason !== null
              }
              onClick={approve}
            >
              Approve sync · {proposal.proposalHash.slice(0, 8)}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
