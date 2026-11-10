import type { CameraClock, Template, TemplateKind } from '@dit/shared';
import { useMemo } from 'react';
import { formatOffset } from '../lib/format.js';

export interface ProjectDraft {
  templateId: string;
  template: TemplateKind;
  name: string;
  monthLabel: string;
  zone: string;
  startDate: string;
  endDate: string;
  dayCutoff: string;
  renameFiles: boolean;
  cameraClocks: CameraClock[];
}

function zones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['UTC', 'Europe/Lisbon', 'Europe/Bucharest', 'America/Los_Angeles'];
  }
}

/** "+02:00" / "-9" / "120" → minutes; null when unparseable. */
export function parseOffset(text: string): number | null {
  const t = text.trim().replace('−', '-');
  const hm = /^([+-])?(\d{1,2}):(\d{2})$/.exec(t);
  if (hm) {
    const m = Number(hm[2]) * 60 + Number(hm[3]);
    return hm[1] === '-' ? -m : m;
  }
  const h = /^([+-]?\d{1,2})h?$/.exec(t);
  if (h) return Number(h[1]) * 60;
  return null;
}

export function ProjectForm({
  draft,
  templates,
  onChange,
}: {
  draft: ProjectDraft;
  templates: Template[];
  onChange: (d: ProjectDraft) => void;
}) {
  const zoneList = useMemo(() => zones(), []);
  const set = <K extends keyof ProjectDraft>(k: K, v: ProjectDraft[K]) => {
    onChange({ ...draft, [k]: v });
  };
  const setClock = (i: number, patch: Partial<CameraClock>) => {
    set(
      'cameraClocks',
      draft.cameraClocks.map((c, j) => (j === i ? { ...c, ...patch, source: 'user' } : c)),
    );
  };
  const nameLabel = draft.template === 'trip' ? 'Location' : 'Name';
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="grid-2" style={{ gap: 12 }}>
        <label className="field">
          <span>Template</span>
          <select
            className="input"
            value={draft.templateId}
            onChange={(e) => {
              const t = templates.find((x) => x.id === e.target.value);
              onChange({
                ...draft,
                templateId: e.target.value,
                template: t?.kind ?? draft.template,
              });
            }}
          >
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} — {t.rootPattern}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{nameLabel}</span>
          <input
            className="input"
            value={draft.name}
            onChange={(e) => {
              set('name', e.target.value);
            }}
            placeholder={draft.template === 'trip' ? 'San Francisco' : 'Name'}
          />
        </label>
        <label className="field">
          <span>Time zone (IANA, where you shot)</span>
          <input
            className="input mono"
            list="iana-zones"
            value={draft.zone}
            onChange={(e) => {
              set('zone', e.target.value);
            }}
          />
          <datalist id="iana-zones">
            {zoneList.map((z) => (
              <option key={z} value={z} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span>Month label (optional override)</span>
          <input
            className="input"
            value={draft.monthLabel}
            placeholder="e.g. October–November 2026"
            onChange={(e) => {
              set('monthLabel', e.target.value);
            }}
          />
        </label>
        <label className="field">
          <span>Start date (Day 01)</span>
          <input
            className="input mono"
            type="date"
            value={draft.startDate}
            onChange={(e) => {
              set('startDate', e.target.value);
            }}
          />
        </label>
        <label className="field">
          <span>End date (optional)</span>
          <input
            className="input mono"
            type="date"
            value={draft.endDate}
            onChange={(e) => {
              set('endDate', e.target.value);
            }}
          />
        </label>
        <label className="field">
          <span>Day cutoff</span>
          <input
            className="input mono"
            type="time"
            value={draft.dayCutoff}
            onChange={(e) => {
              set('dayCutoff', e.target.value);
            }}
          />
        </label>
        <label className="field">
          <span>File names</span>
          <label className="row" style={{ height: 30 }}>
            <input
              type="checkbox"
              checked={draft.renameFiles}
              onChange={(e) => {
                set('renameFiles', e.target.checked);
              }}
            />
            <span className="mono" style={{ fontSize: 12 }}>
              YYYYMMDD_HHMMSS_Camera_Original.ext
            </span>
          </label>
        </label>
      </div>
      <div>
        <div className="row" style={{ marginBottom: 6 }}>
          <h3>Camera clock offsets</h3>
          <span className="faint">
            time the camera showed vs UTC — fixed, cameras do not follow DST
          </span>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th>Camera key</th>
              <th>Offset</th>
              <th>Source</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {draft.cameraClocks.map((c, i) => (
              <tr key={i}>
                <td>
                  <input
                    className="input mono"
                    value={c.cameraKey}
                    aria-label="Camera key"
                    onChange={(e) => {
                      setClock(i, { cameraKey: e.target.value });
                    }}
                  />
                </td>
                <td>
                  <input
                    className="input mono"
                    style={{ width: 90 }}
                    aria-label="Offset"
                    defaultValue={formatOffset(c.offsetMinutes).replace('−', '-')}
                    onBlur={(e) => {
                      const m = parseOffset(e.target.value);
                      if (m !== null) setClock(i, { offsetMinutes: m });
                      e.target.value = formatOffset(m ?? c.offsetMinutes).replace('−', '-');
                    }}
                  />
                </td>
                <td className="faint">{c.source}</td>
                <td className="r">
                  <button
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      set(
                        'cameraClocks',
                        draft.cameraClocks.filter((_, j) => j !== i),
                      );
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <button
          className="btn btn-sm"
          style={{ marginTop: 8 }}
          onClick={() => {
            set('cameraClocks', [
              ...draft.cameraClocks,
              { cameraKey: '', offsetMinutes: 0, source: 'user' },
            ]);
          }}
        >
          Add camera offset
        </button>
      </div>
    </div>
  );
}
