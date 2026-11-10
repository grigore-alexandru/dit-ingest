import type { InboxTarget, ApiPlan, ApiPlanEdit, ApiPlanItem, PlanTreeNode } from '@dit/shared';
import { useMemo, useState } from 'react';
import { Thumb } from '../components/common.js';
import {
  formatBytes,
  formatCount,
  formatLocalDate,
  formatLocalDateTime,
  formatOffset,
} from '../lib/format.js';

type Edit = (edits: ApiPlanEdit[]) => void;

/** Candidate project days for move / assign selects: Day 00 dates in the inbox + start…end (or +13). */
export function candidateDays(plan: ApiPlan): string[] {
  const out = new Set<string>();
  const start = Date.parse(`${plan.project.startDate}T00:00:00Z`);
  const end = plan.project.endDate
    ? Date.parse(`${plan.project.endDate}T00:00:00Z`)
    : start + 13 * 86_400_000;
  for (let t = start - 86_400_000; t <= end; t += 86_400_000)
    out.add(new Date(t).toISOString().slice(0, 10));
  for (const d of plan.days) out.add(d.day);
  return [...out].sort();
}

function dayOption(plan: ApiPlan, day: string): string {
  const n =
    Math.round(
      (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${plan.project.startDate}T00:00:00Z`)) /
        86_400_000,
    ) + 1;
  return `Day ${String(Math.max(0, n)).padStart(2, '0')} - ${formatLocalDate(day)}`;
}

function DaySelect({
  plan,
  value,
  onPick,
  label,
}: {
  plan: ApiPlan;
  value: string;
  onPick: (day: string) => void;
  label: string;
}) {
  return (
    <select
      className="input"
      style={{ height: 24 }}
      aria-label={label}
      value={value}
      onChange={(e) => {
        if (e.target.value) onPick(e.target.value);
      }}
    >
      <option value="">{label}…</option>
      {candidateDays(plan).map((d) => (
        <option key={d} value={d}>
          {dayOption(plan, d)}
        </option>
      ))}
    </select>
  );
}

// ---------------------------------------------------------------- tree

export function TreeSection({
  plan,
  onEdit,
  busy,
}: {
  plan: ApiPlan;
  onEdit: Edit;
  busy: boolean;
}) {
  const [open, setOpen] = useState<Set<string>>(
    () => new Set(['', ...plan.tree.children.map((c) => c.path)]),
  );
  const [folder, setFolder] = useState<string | null>(null);
  const itemsByFolder = useMemo(() => {
    const m = new Map<string, ApiPlanItem[]>();
    for (const i of plan.items) {
      if (i.targetPath === null) continue;
      const dir = i.targetPath.slice(0, i.targetPath.lastIndexOf('/'));
      m.set(dir, [...(m.get(dir) ?? []), i]);
    }
    return m;
  }, [plan.items]);

  const rows: { n: PlanTreeNode; depth: number }[] = [];
  const walk = (n: PlanTreeNode, depth: number) => {
    rows.push({ n, depth });
    if (open.has(n.path))
      n.children.forEach((c) => {
        walk(c, depth + 1);
      });
  };
  walk(plan.tree, 0);
  const files = folder !== null ? (itemsByFolder.get(folder) ?? []) : [];

  return (
    <div className="grid-2">
      <div className="panel tree" data-testid="plan-tree">
        <div className="tree-row faint" style={{ fontSize: 11.5 }}>
          <span>Folder</span>
          <span className="r">Files</span>
          <span className="r">Size</span>
          <span className="r">New · existing · conflicts</span>
        </div>
        {rows.map(({ n, depth }) => {
          const leaf = n.children.length === 0;
          return (
            <div
              key={n.path || 'root'}
              className="tree-row"
              style={{
                cursor: 'pointer',
                background: folder === n.path ? 'var(--line-2)' : undefined,
              }}
              onClick={() => {
                if (leaf) setFolder(n.path);
                else
                  setOpen((o) => {
                    const x = new Set(o);
                    if (x.has(n.path)) x.delete(n.path);
                    else x.add(n.path);
                    return x;
                  });
              }}
            >
              <span className="tree-name" style={{ paddingLeft: depth * 14 }}>
                <span className="faint mono">{leaf ? '·' : open.has(n.path) ? '▾' : '▸'}</span>
                {depth === 0 ? <strong>{n.name}</strong> : n.name}
              </span>
              <span className="num">{formatCount(n.files)}</span>
              <span className="num">{formatBytes(n.bytes)}</span>
              <span className="num faint">
                {n.newFiles} · {n.existingFiles} ·{' '}
                {n.conflicts > 0 ? <span className="accent">{n.conflicts}</span> : 0}
              </span>
            </div>
          );
        })}
      </div>
      <div className="panel">
        <div className="panel-head">
          <h2>{folder ?? 'Select a folder'}</h2>
        </div>
        {folder !== null && (
          <table className="table">
            <tbody>
              {files.map((i) => (
                <tr key={i.itemId}>
                  <td className="mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                    {i.targetPath?.split('/').pop()}
                    <div className="faint">
                      {i.sourcePath} · {i.timeSource} · {i.timeConfidence}
                    </div>
                    {i.warnings.map((w) => (
                      <div key={w} className="accent">
                        {w}
                      </div>
                    ))}
                  </td>
                  <td className="r num">{formatBytes(i.sizeBytes)}</td>
                  <td className="r">
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <DaySelect
                        plan={plan}
                        value=""
                        label="Move group to"
                        onPick={(day) => {
                          onEdit([{ op: 'move-to-day', refs: { groupIds: [i.groupId] }, day }]);
                        }}
                      />
                      <button
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => {
                          onEdit([{ op: 'exclude', refs: { itemIds: [i.itemId] } }]);
                        }}
                      >
                        Exclude
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- days

export function DaysSection({ plan }: { plan: ApiPlan }) {
  return (
    <div className="stack">
      {plan.days.map((d) => (
        <div className="panel" key={d.day}>
          <div className="panel-head">
            <h3>{d.label}</h3>
            <span className="spacer" />
            <span className="num muted">
              {formatCount(d.files)} files · {formatBytes(d.bytes)}
            </span>
          </div>
          <div className="panel-body thumbs">
            {d.thumbnailIds.map((t) => (
              <Thumb key={t} id={t} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- calibration

export function CalibrationSection({
  plan,
  onEdit,
  busy,
}: {
  plan: ApiPlan;
  onEdit: Edit;
  busy: boolean;
}) {
  return (
    <div className="stack">
      {plan.cameras.map((c) => (
        <div className="panel" key={c.cameraKey}>
          <div className="panel-head">
            <h3>{c.model}</h3>
            <span className="faint mono">
              {c.serial ?? 'no serial'} · {formatCount(c.items)} files
            </span>
            <span className="spacer" />
            <label className="row">
              <span className="faint">Label</span>
              <input
                className="input mono"
                style={{ width: 120, height: 26 }}
                defaultValue={c.label}
                aria-label={`Label for ${c.model}`}
                onBlur={(e) => {
                  if (e.target.value.trim() && e.target.value !== c.label)
                    onEdit([
                      {
                        op: 'set-camera-label',
                        cameraKey: c.cameraKey,
                        label: e.target.value.trim(),
                      },
                    ]);
                }}
              />
            </label>
            <span className="row">
              <span className="faint">Clock</span>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  onEdit([
                    {
                      op: 'set-camera-offset',
                      cameraKey: c.cameraKey,
                      offsetMinutes: c.clock.offsetMinutes - 60,
                    },
                  ]);
                }}
              >
                −1h
              </button>
              <span className="mono" data-testid={`offset-${c.cameraKey}`}>
                UTC{formatOffset(c.clock.offsetMinutes)}
              </span>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  onEdit([
                    {
                      op: 'set-camera-offset',
                      cameraKey: c.cameraKey,
                      offsetMinutes: c.clock.offsetMinutes + 60,
                    },
                  ]);
                }}
              >
                +1h
              </button>
              <span className="tag">{c.clock.source}</span>
            </span>
          </div>
          <div className="panel-body row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
            {c.samples.length === 0 && (
              <span className="faint">No samples with a usable time.</span>
            )}
            {c.samples.map((s) => (
              <figure key={s.itemId} style={{ margin: 0 }}>
                <Thumb id={s.thumbnailId} large alt={s.originalName} />
                <figcaption style={{ fontSize: 12, marginTop: 4 }}>
                  <span className="mono">{s.originalName}</span>
                  <div>
                    appears at{' '}
                    <strong className="mono">{formatLocalDateTime(s.captureLocal)}</strong>
                  </div>
                  <div className="faint">{s.zone} — correct?</div>
                </figcaption>
              </figure>
            ))}
          </div>
          <div
            className="panel-body faint"
            style={{ borderTop: '1px solid var(--line-2)', fontSize: 12 }}
          >
            If the times are wrong, shift the camera clock; the correction applies to every file
            from this camera.
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- inbox

const INBOX_REASON = {
  'before-project': 'Before the project start',
  'after-project': 'After the project end',
  'no-time': 'No usable capture time',
  'other-project-range': "Matches another project's dates",
} as const;

/** "Day 00 - 03.11.2026" → "2026-11-03". */
export function suggestionDay(s: string | null): string | null {
  const m = s ? /(\d{2})\.(\d{2})\.(\d{4})/.exec(s) : null;
  return m ? `${m[3] ?? ''}-${m[2] ?? ''}-${m[1] ?? ''}` : null;
}

export function InboxSection({
  plan,
  onEdit,
  busy,
  projects,
}: {
  plan: ApiPlan;
  onEdit: Edit;
  busy: boolean;
  projects: { id: string; name: string }[];
}) {
  const byId = useMemo(() => new Map(plan.items.map((i) => [i.itemId, i])), [plan.items]);
  if (plan.inbox.length === 0)
    return <div className="empty">Inbox is empty — every file has a place.</div>;
  const assign = (itemIds: string[], target: InboxTarget) => {
    onEdit([{ op: 'assign-inbox', refs: { itemIds }, target }]);
  };
  const withSuggestion = plan.inbox.filter((e) => e.suggestion !== null);
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Inbox · {plan.inbox.length}</h2>
        <span className="faint">
          The plan cannot be approved until each file is assigned, sent to another project, or
          accepted into Unsorted.
        </span>
        <span className="spacer" />
        {withSuggestion.length > 0 && (
          <button
            className="btn btn-sm btn-dark"
            disabled={busy}
            onClick={() => {
              const edits: ApiPlanEdit[] = withSuggestion.map((e) => ({
                op: 'assign-inbox',
                refs: { itemIds: [e.itemId] },
                target: { kind: 'day', day: suggestionDay(e.suggestion) ?? plan.project.startDate },
              }));
              onEdit(edits);
            }}
          >
            Accept {withSuggestion.length} Day 00 suggestion(s)
          </button>
        )}
      </div>
      <table className="table">
        <thead>
          <tr>
            <th />
            <th>File</th>
            <th>Reason</th>
            <th>Capture time</th>
            <th className="r">Decision</th>
          </tr>
        </thead>
        <tbody>
          {plan.inbox.map((e) => {
            const i = byId.get(e.itemId);
            return (
              <tr key={e.itemId} data-testid="inbox-row">
                <td style={{ width: 70 }}>
                  <Thumb id={i?.thumbnailId ?? null} />
                </td>
                <td className="mono" style={{ fontSize: 11.5 }}>
                  {i?.originalName}
                  <div className="faint">{i?.sourcePath}</div>
                </td>
                <td>
                  {INBOX_REASON[e.reason]}
                  {e.suggestion && <div className="faint">Suggested: {e.suggestion}</div>}
                </td>
                <td className="mono">{formatLocalDateTime(i?.captureLocal ?? null)}</td>
                <td className="r">
                  <div className="row" style={{ justifyContent: 'flex-end' }}>
                    <DaySelect
                      plan={plan}
                      value=""
                      label="Assign to day"
                      onPick={(day) => {
                        assign([e.itemId], { kind: 'day', day });
                      }}
                    />
                    <select
                      className="input"
                      style={{ height: 24 }}
                      aria-label="Send to project"
                      value=""
                      onChange={(ev) => {
                        if (ev.target.value)
                          assign([e.itemId], { kind: 'other-project', projectId: ev.target.value });
                      }}
                    >
                      <option value="">Other project…</option>
                      {projects
                        .filter((p) => p.id !== plan.project.projectId)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                    </select>
                    <button
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => {
                        assign([e.itemId], { kind: 'unsorted' });
                      }}
                    >
                      Unsorted
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- excluded / duplicates / accounting

export function ExcludedSection({
  plan,
  onEdit,
  busy,
}: {
  plan: ApiPlan;
  onEdit: Edit;
  busy: boolean;
}) {
  return (
    <div className="stack">
      <div className="panel">
        <div className="panel-head">
          <h2>Excluded · {plan.excluded.length}</h2>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Source path</th>
              <th>Reason</th>
              <th>Detail</th>
              <th className="r">Size</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {plan.excluded.map((e) => (
              <tr key={`${e.sourceVolumeKey}:${e.sourcePath}`}>
                <td className="mono" style={{ fontSize: 11.5 }}>
                  {e.sourcePath}
                </td>
                <td>
                  <span className="tag">{e.reason}</span>
                </td>
                <td className="muted">{e.detail}</td>
                <td className="r num">{formatBytes(e.sizeBytes)}</td>
                <td className="r">
                  {e.itemId && (
                    <button
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => {
                        onEdit([{ op: 'include', refs: { itemIds: [e.itemId ?? ''] } }]);
                      }}
                    >
                      Include
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel">
        <div className="panel-head">
          <h2>Duplicates · {plan.duplicates.length}</h2>
        </div>
        {plan.duplicates.length === 0 ? (
          <div className="empty">None</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Source path</th>
                <th>Identical content already at</th>
                <th className="r">Size</th>
              </tr>
            </thead>
            <tbody>
              {plan.duplicates.map((d) => (
                <tr key={d.sourcePath}>
                  <td className="mono" style={{ fontSize: 11.5 }}>
                    {d.sourcePath}
                  </td>
                  <td className="mono muted" style={{ fontSize: 11.5 }}>
                    {d.duplicateOf}
                  </td>
                  <td className="r num">{formatBytes(d.sizeBytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

export function AccountingSection({ plan }: { plan: ApiPlan }) {
  return (
    <div className="panel">
      <table className="table">
        <thead>
          <tr>
            <th>Source</th>
            <th className="r">On card</th>
            <th className="r">To copy</th>
            <th className="r">Already present</th>
            <th className="r">Duplicates</th>
            <th className="r">Excluded</th>
            <th className="r">Inbox</th>
            <th>Closes</th>
          </tr>
        </thead>
        <tbody>
          {plan.accounting.map((a) => (
            <tr key={a.sourceVolumeKey}>
              <td>
                {plan.sources.find((s) => s.volumeKey === a.sourceVolumeKey)?.label ??
                  a.sourceVolumeKey}
              </td>
              <td className="r num">{a.cardTotal}</td>
              <td className="r num">{a.toCopy}</td>
              <td className="r num">{a.alreadyPresent}</td>
              <td className="r num">{a.duplicates}</td>
              <td className="r num">{a.excluded}</td>
              <td className="r num">{a.inbox}</td>
              <td>
                {a.balanced ? (
                  <span className="tag tag-solid">balanced</span>
                ) : (
                  <span className="tag tag-accent">does not close</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
