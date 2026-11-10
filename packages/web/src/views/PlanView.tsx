import type { ApiPlan, ApiPlanEdit } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { ApproveBar } from '../components/ApproveBar.js';
import { Bar, errorText, ErrorNote, Loading, useAsync } from '../components/common.js';
import { formatBytes, formatCount, formatDuration, formatIso } from '../lib/format.js';
import { navigate } from '../lib/router.js';
import {
  AccountingSection,
  CalibrationSection,
  DaysSection,
  ExcludedSection,
  InboxSection,
  TreeSection,
} from './PlanSections.js';

const TABS = ['tree', 'days', 'calibration', 'inbox', 'excluded', 'accounting'] as const;
type Tab = (typeof TABS)[number];

function DestinationSpace({ plan }: { plan: ApiPlan }) {
  return (
    <div className="grid-3" style={{ marginBottom: 16 }}>
      {plan.destinations.map((d) => {
        const need = d.requiredBytes + d.marginBytes;
        return (
          <div className="panel" key={d.driveId}>
            <div className="panel-head">
              <h3>{d.name}</h3>
              <span className="spacer" />
              {d.sufficient ? (
                <span className="tag">space ok</span>
              ) : (
                <span className="tag tag-accent">not enough space</span>
              )}
            </div>
            <div className="panel-body stack" style={{ gap: 8 }}>
              <Bar fraction={d.freeBytes > 0 ? need / d.freeBytes : 1} accent={!d.sufficient} />
              <dl className="kv num" style={{ fontSize: 12 }}>
                <dt>Needed</dt>
                <dd>
                  {formatBytes(d.requiredBytes)} + {formatBytes(d.marginBytes)} margin
                </dd>
                <dt>Free</dt>
                <dd>{formatBytes(d.freeBytes)}</dd>
                <dt>Files</dt>
                <dd>
                  {formatCount(d.newFiles)} new · {formatCount(d.existingFiles)} existing ·{' '}
                  {d.conflicts > 0 ? (
                    <span className="accent">{d.conflicts} conflicts</span>
                  ) : (
                    '0 conflicts'
                  )}
                </dd>
                <dt>Duration</dt>
                <dd>≈ {formatDuration(d.estimatedSeconds)}</dd>
              </dl>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function PlanView({ planId }: { planId: string }) {
  const api = useApi();
  const state = useAsync(() => api.getPlan(planId), [api, planId]);
  const projects = useAsync(() => api.listProjects(), [api]);
  const [tab, setTab] = useState<Tab>('tree');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const plan = state.data;
  if (!plan)
    return (
      <div className="page">{state.loading ? <Loading /> : <ErrorNote error={state.error} />}</div>
    );

  const run = (fn: () => Promise<ApiPlan | undefined>) => {
    setBusy(true);
    fn()
      .then(
        (p) => {
          if (p) state.setData(p);
          setError(null);
        },
        (e: unknown) => {
          setError(errorText(e));
        },
      )
      .finally(() => {
        setBusy(false);
      });
  };
  const onEdit = (edits: ApiPlanEdit[]) => {
    run(() => api.editPlan(plan.planId, { edits }));
  };
  const total = plan.tree;
  const projectOptions = (projects.data?.projects ?? []).map((p) => ({
    id: p.settings.projectId,
    name: p.folderName,
  }));

  const label = (t: Tab) =>
    t === 'inbox'
      ? `Inbox (${String(plan.inbox.length)})`
      : t === 'excluded'
        ? `Excluded (${String(plan.excluded.length + plan.duplicates.length)})`
        : t === 'calibration'
          ? 'Time calibration'
          : t.charAt(0).toUpperCase() + t.slice(1);

  return (
    <div className="page">
      <div className="page-head">
        <h1>{plan.projectFolderName}</h1>
        <span className={plan.state === 'draft' ? 'tag' : 'tag tag-solid'}>{plan.state}</span>
        <span className="spacer" />
        <span className="faint mono">
          plan {plan.planId.slice(0, 8)} · built {formatIso(plan.createdAt)}
        </span>
      </div>
      <p className="muted" style={{ marginTop: -8 }}>
        Dry run: {formatCount(total.files)} files · {formatBytes(total.bytes)} from{' '}
        {plan.sources.map((s) => s.label).join(', ')} ·{' '}
        {plan.lowConfidence.length > 0 && (
          <span className="accent">{plan.lowConfidence.length} with low time confidence · </span>
        )}
        zone {plan.project.zones[0]?.zone} · cutoff {plan.project.dayCutoff}
      </p>
      <ErrorNote error={error} />
      <DestinationSpace plan={plan} />
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => {
              setTab(t);
            }}
          >
            {label(t)}
            {t === 'inbox' && plan.inbox.length > 0 && <span className="accent"> ●</span>}
          </button>
        ))}
      </div>
      {tab === 'tree' && <TreeSection plan={plan} onEdit={onEdit} busy={busy} />}
      {tab === 'days' && <DaysSection plan={plan} />}
      {tab === 'calibration' && <CalibrationSection plan={plan} onEdit={onEdit} busy={busy} />}
      {tab === 'inbox' && (
        <InboxSection plan={plan} onEdit={onEdit} busy={busy} projects={projectOptions} />
      )}
      {tab === 'excluded' && <ExcludedSection plan={plan} onEdit={onEdit} busy={busy} />}
      {tab === 'accounting' && <AccountingSection plan={plan} />}
      <ApproveBar
        plan={plan}
        busy={busy}
        onApprove={() => {
          run(() => api.approvePlan(plan.planId, { planHash: plan.planHash }));
        }}
        onStart={() => {
          run(async () => {
            await api.createJob({ planId: plan.planId });
            navigate('/live');
            return undefined;
          });
        }}
      />
    </div>
  );
}
