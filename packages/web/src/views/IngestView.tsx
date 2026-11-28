import type { Destination, IsoUtc, Project, Source, Template } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { Bar, errorText, ErrorNote, Loading, useAsync } from '../components/common.js';
import { DEVICE_LABEL, DeviceIcon } from '../components/DeviceIcon.js';
import { formatBytes, formatCount, formatLocalDateTime } from '../lib/format.js';
import { navigate } from '../lib/router.js';
import { useEngine } from '../state/engine.js';
import { ProjectForm, type ProjectDraft } from './ProjectForm.js';

const RECOGNITION: Record<string, string> = {
  'same-unchanged': 'known card, unchanged',
  'same-new-files': 'known card, new files',
  'same-deleted-files': 'known card, files deleted',
  reformatted: 'known card, reformatted',
  unknown: 'new card',
};

function draftOf(p: Project): ProjectDraft {
  const s = p.settings;
  return {
    templateId: p.templateId,
    template: s.template,
    name: s.name,
    monthLabel: s.monthLabel ?? '',
    zone: s.zones[0]?.zone ?? 'UTC',
    startDate: s.startDate,
    endDate: s.endDate ?? '',
    dayCutoff: s.dayCutoff,
    renameFiles: s.renameFiles,
    cameraClocks: s.cameraClocks,
  };
}

function blankDraft(templates: Template[]): ProjectDraft {
  const t = templates[0];
  return {
    templateId: t?.id ?? 'builtin-trip',
    template: t?.kind ?? 'trip',
    name: '',
    monthLabel: '',
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    startDate: new Date().toISOString().slice(0, 10),
    endDate: '',
    dayCutoff: '04:00',
    renameFiles: true,
    cameraClocks: [],
  };
}

function settingsBody(d: ProjectDraft) {
  return {
    templateId: d.templateId,
    template: d.template,
    name: d.name.trim(),
    monthLabel: d.monthLabel.trim() || null,
    startDate: d.startDate,
    endDate: d.endDate || null,
    zones: [{ zone: d.zone, fromUtc: null as IsoUtc | null }],
    cameraClocks: d.cameraClocks.filter((c) => c.cameraKey.trim() !== ''),
    dayCutoff: d.dayCutoff,
    renameFiles: d.renameFiles,
  };
}

const CATEGORY_LABEL: Record<string, string> = {
  photo: 'Photos',
  video: 'Videos',
  audio: 'Audio',
  other: 'Other',
};

/** Free space of a volume as a bar plus "x free of y" (nothing when the volume is unknown). */
function Capacity({ volume }: { volume: Source['volume'] | null }) {
  if (!volume || volume.capacityBytes <= 0) return null;
  const used = volume.capacityBytes - volume.freeBytes;
  return (
    <div style={{ marginTop: 4 }}>
      <Bar
        fraction={used / volume.capacityBytes}
        accent={volume.freeBytes / volume.capacityBytes < 0.1}
      />
      <div className="faint mono" style={{ fontSize: 11.5 }}>
        {formatBytes(volume.freeBytes)} free of {formatBytes(volume.capacityBytes)} ·{' '}
        {formatBytes(used)} used
      </div>
    </div>
  );
}

/** File count and size per type (Photos / Videos / …) and per extension (ARW, MP4, …). */
function FileTypes({ scan }: { scan: Source['scan'] }) {
  if (scan.state !== 'scanned' || scan.fileCount === 0) return null;
  return (
    <div style={{ marginTop: 4 }}>
      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
        {scan.byCategory.map((c) => (
          <span key={c.category} className="tag" title={formatBytes(c.bytes)}>
            {CATEGORY_LABEL[c.category] ?? c.category}: {formatCount(c.files)} ·{' '}
            {formatBytes(c.bytes)}
          </span>
        ))}
      </div>
      <div className="faint mono" style={{ fontSize: 11.5, marginTop: 2 }}>
        {scan.byExtension
          .map(
            (e) =>
              `${e.ext === '' ? '(none)' : e.ext} ${formatCount(e.files)} · ${formatBytes(e.bytes)}`,
          )
          .join('  |  ')}
      </div>
    </div>
  );
}

function SourceRow({
  s,
  checked,
  onToggle,
}: {
  s: Source;
  checked: boolean;
  onToggle: () => void;
}) {
  const title = s.card?.shortLabel ?? s.folderPath ?? s.volume.label ?? s.volume.volumeKey;
  return (
    <label className="pick">
      <input type="checkbox" checked={checked} onChange={onToggle} aria-label={`Source ${title}`} />
      <DeviceIcon kind={s.volume.kind} />
      <div style={{ minWidth: 0 }}>
        <div className="row">
          <strong>{title}</strong>
          {s.card && (
            <span className="tag">{RECOGNITION[s.card.recognition] ?? s.card.recognition}</span>
          )}
          {s.sourceKind === 'folder' && <span className="tag">folder · read-only</span>}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>
          {[DEVICE_LABEL[s.volume.kind], s.scan.cameras.join(', '), s.readerName]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div className="faint mono" style={{ fontSize: 11.5 }}>
          {formatCount(s.scan.fileCount)} files · {formatBytes(s.scan.totalBytes)} ·{' '}
          {formatLocalDateTime(s.scan.firstCaptureLocal)} →{' '}
          {formatLocalDateTime(s.scan.lastCaptureLocal)}
        </div>
        <FileTypes scan={s.scan} />
        <Capacity volume={s.sourceKind === 'folder' ? null : s.volume} />
      </div>
      <span className="faint mono">{s.volume.fsType}</span>
    </label>
  );
}

function DestRow({
  d,
  checked,
  onToggle,
}: {
  d: Destination;
  checked: boolean;
  onToggle: () => void;
}) {
  const disabled = !d.connected || d.driveId === null;
  return (
    <label className="pick" aria-disabled={disabled}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onToggle}
        aria-label={`Destination ${d.name}`}
      />
      <DeviceIcon kind={d.volume?.kind ?? 'unknown'} />
      <div style={{ minWidth: 0 }}>
        <strong>{d.name}</strong>
        <div className="muted" style={{ fontSize: 12 }}>
          {d.volume
            ? `${DEVICE_LABEL[d.volume.kind]} · ${d.volume.fsType.toUpperCase()}`
            : 'Not connected'}
        </div>
        <Capacity volume={d.volume} />
        {d.warnings.map((w) => (
          <div key={w} className="faint" style={{ fontSize: 11.5 }}>
            {w}
          </div>
        ))}
      </div>
      <span />
    </label>
  );
}

export function IngestView() {
  const api = useApi();
  const { status } = useEngine();
  const projects = useAsync(() => api.listProjects(), [api]);
  const templates = useAsync(() => api.listTemplates(), [api]);
  const [projectChoice, setProjectId] = useState<string>('');
  const [draftState, setDraft] = useState<ProjectDraft | null>(null);
  const [srcSel, setSrcSel] = useState<Set<string>>(new Set());
  const [dstChoice, setDstSel] = useState<Set<string> | null>(null);
  const [folder, setFolder] = useState('');
  const [destFolder, setDestFolder] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const projectList = projects.data?.projects ?? [];
  const templateList = templates.data?.templates ?? [];
  // Defaults derive from server data until the user makes a choice.
  const projectId = projectChoice || (projectList[0]?.settings.projectId ?? '__new');
  const current = projectList.find((p) => p.settings.projectId === projectId) ?? null;
  const draft =
    draftState ?? (current ? draftOf(current) : templates.data ? blankDraft(templateList) : null);
  const dstSel =
    dstChoice ??
    new Set(
      (status?.destinations ?? []).flatMap((d) =>
        d.connected && d.driveId !== null ? [d.driveId] : [],
      ),
    );

  if (!status || projects.loading || templates.loading || !draft)
    return (
      <div className="page">
        <Loading />
        <ErrorNote error={projects.error ?? templates.error} />
      </div>
    );

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  const saveProject = async (): Promise<string> => {
    const body = settingsBody(draft);
    if (!current) {
      const p = await api.createProject(body);
      projects.reload();
      setProjectId(p.settings.projectId);
      return p.settings.projectId;
    }
    await api.updateProject(current.settings.projectId, {
      ...body,
      dayNightSplit: current.settings.dayNightSplit,
      requiredCopies: current.settings.requiredCopies,
    });
    projects.reload();
    return current.settings.projectId;
  };

  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    fn()
      .then(
        () => {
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

  const buildPlan = () => {
    run(async () => {
      const body = settingsBody(draft);
      const pid = current ? current.settings.projectId : await saveProject();
      const plan = await api.buildPlan({
        projectId: pid,
        sources: [...srcSel],
        destinations: [...dstSel],
        // Unsaved edits apply to this plan only.
        overrides: {
          zones: body.zones,
          cameraClocks: body.cameraClocks,
          dayCutoff: body.dayCutoff,
          renameFiles: body.renameFiles,
        },
      });
      navigate(`/plan/${plan.planId}`);
    });
  };

  const canBuild = srcSel.size > 0 && dstSel.size > 0 && draft.name.trim() !== '' && !busy;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Ingest</h1>
        <span className="muted">
          Pick sources and destinations, set the project, then preview the plan. Nothing is copied
          before you approve.
        </span>
      </div>
      <ErrorNote error={error} />
      <div className="grid-2">
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h2>Sources</h2>
              <span className="spacer" />
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  run(async () => {
                    await api.scan({});
                  });
                }}
              >
                Rescan
              </button>
            </div>
            {status.sources.length === 0 && (
              <div className="empty">Insert a card or add a folder</div>
            )}
            {status.sources.map((s) => (
              <SourceRow
                key={s.volume.volumeKey}
                s={s}
                checked={srcSel.has(s.volume.volumeKey)}
                onToggle={() => {
                  setSrcSel(toggle(srcSel, s.volume.volumeKey));
                }}
              />
            ))}
            <div className="panel-body row" style={{ borderTop: '1px solid var(--line-2)' }}>
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="/path/to/folder (read-only source)"
                value={folder}
                onChange={(e) => {
                  setFolder(e.target.value);
                }}
              />
              <button
                className="btn btn-sm"
                disabled={!folder.trim() || busy}
                onClick={() => {
                  run(async () => {
                    await api.scan({ folderPaths: [folder.trim()] });
                    setFolder('');
                  });
                }}
              >
                Add folder
              </button>
            </div>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Destinations</h2>
              <span className="spacer" />
              <span className="faint">
                {dstSel.size} selected · project requires {current?.settings.requiredCopies ?? 2}{' '}
                copies
              </span>
            </div>
            {status.destinations.map((d) => (
              <DestRow
                key={d.driveId ?? d.name}
                d={d}
                checked={d.driveId !== null && dstSel.has(d.driveId)}
                onToggle={() => {
                  if (d.driveId) setDstSel(toggle(dstSel, d.driveId));
                }}
              />
            ))}
            <div className="panel-body row" style={{ borderTop: '1px solid var(--line-2)' }}>
              <input
                className="input mono"
                style={{ flex: 1 }}
                placeholder="/path/to/drive-or-folder (destination)"
                value={destFolder}
                onChange={(e) => {
                  setDestFolder(e.target.value);
                }}
              />
              <button
                className="btn btn-sm"
                disabled={!destFolder.trim() || busy}
                onClick={() => {
                  run(async () => {
                    await api.addDestination({ path: destFolder.trim() });
                    setDestFolder('');
                  });
                }}
              >
                Add destination
              </button>
            </div>
          </section>
        </div>
        <section className="panel">
          <div className="panel-head">
            <h2>Project</h2>
            <span className="spacer" />
            <select
              className="input"
              aria-label="Project"
              value={projectId || '__new'}
              onChange={(e) => {
                const p = projectList.find((x) => x.settings.projectId === e.target.value);
                setProjectId(p ? p.settings.projectId : '__new');
                setDraft(p ? draftOf(p) : blankDraft(templateList));
              }}
            >
              {projectList.map((p) => (
                <option key={p.settings.projectId} value={p.settings.projectId}>
                  {p.folderName}
                </option>
              ))}
              <option value="__new">New project…</option>
            </select>
          </div>
          <div className="panel-body">
            <ProjectForm draft={draft} templates={templateList} onChange={setDraft} />
          </div>
          <div className="panel-body row" style={{ borderTop: '1px solid var(--line-2)' }}>
            <button
              className="btn"
              disabled={busy || draft.name.trim() === ''}
              onClick={() => {
                run(async () => {
                  await saveProject();
                });
              }}
            >
              {current ? 'Save to project' : 'Create project'}
            </button>
            <span className="spacer" style={{ flex: 1 }} />
            <button className="btn btn-primary" disabled={!canBuild} onClick={buildPlan}>
              Preview plan
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
