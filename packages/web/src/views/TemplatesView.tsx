import { TEMPLATE_TOKENS, type Template, type TemplateNode } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { errorText, ErrorNote, Loading, useAsync } from '../components/common.js';

const SAMPLE: Record<string, string[]> = {
  '{Location}': ['Lisbon'],
  '{Name}': ['Lisbon'],
  '{Month YYYY}': ['November 2026'],
  '{Category}': ['Photos', 'Videos'],
  '{Day NN}': ['01', '02'],
  '{DD.MM.YYYY}': ['04.11.2026', '05.11.2026'],
  '{Camera}': ['A6400', 'HERO12'],
  '{YYYYMMDD}': ['20261104'],
  '{HHMMSS}': ['143012'],
  '{OriginalName}': ['DSC01841'],
  '{ext}': ['ARW'],
};

/** Renders a pattern with sample value #i of each token. */
export function renderPattern(pattern: string, i = 0): string {
  return pattern.replace(/\{[^}]+\}/g, (tok) => {
    const v = SAMPLE[tok];
    return v ? (v[i % v.length] ?? tok) : tok;
  });
}

/** Expanded sample tree: category/day/camera levels repeat twice, static once. */
export function previewLines(nodes: TemplateNode[], depth = 0): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const reps = n.role === 'static' ? 1 : 2;
    for (let i = 0; i < reps; i++) {
      out.push(`${'  '.repeat(depth)}${renderPattern(n.pattern, i)}/`);
      out.push(...previewLines(n.children, depth + 1));
    }
  }
  return out;
}

let nodeSeq = 0;
const newNode = (): TemplateNode => ({
  id: `n${String(Date.now())}-${String(nodeSeq++)}`,
  pattern: 'New folder',
  role: 'static',
  children: [],
});

function mapTree(
  nodes: TemplateNode[],
  id: string,
  fn: (n: TemplateNode) => TemplateNode | null,
): TemplateNode[] {
  const out: TemplateNode[] = [];
  for (const n of nodes) {
    if (n.id === id) {
      const r = fn(n);
      if (r) out.push(r);
    } else out.push({ ...n, children: mapTree(n.children, id, fn) });
  }
  return out;
}

function NodeEditor({
  node,
  depth,
  onChange,
}: {
  node: TemplateNode;
  depth: number;
  onChange: (id: string, fn: (n: TemplateNode) => TemplateNode | null) => void;
}) {
  return (
    <>
      <div className="tree-row" style={{ gridTemplateColumns: 'minmax(0,1fr) auto auto auto' }}>
        <span className="tree-name" style={{ paddingLeft: depth * 18 }}>
          <svg width="14" height="12" viewBox="0 0 14 12" aria-hidden>
            <path
              d="M1 1.5h4l1.5 1.5H13v7.5H1z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
            />
          </svg>
          <input
            className="input mono"
            style={{ height: 24, flex: 1 }}
            value={node.pattern}
            aria-label="Folder pattern"
            onChange={(e) => {
              onChange(node.id, (n) => ({ ...n, pattern: e.target.value }));
            }}
          />
        </span>
        <select
          className="input"
          style={{ height: 24 }}
          value={node.role}
          aria-label="Folder role"
          onChange={(e) => {
            onChange(node.id, (n) => ({ ...n, role: e.target.value as TemplateNode['role'] }));
          }}
        >
          <option value="static">static</option>
          <option value="category">per category</option>
          <option value="day">per day</option>
          <option value="camera">per camera</option>
        </select>
        <button
          className="btn btn-sm"
          onClick={() => {
            onChange(node.id, (n) => ({ ...n, children: [...n.children, newNode()] }));
          }}
        >
          + child
        </button>
        <button
          className="btn btn-sm btn-ghost"
          onClick={() => {
            onChange(node.id, () => null);
          }}
        >
          Remove
        </button>
      </div>
      {node.children.map((c) => (
        <NodeEditor key={c.id} node={c} depth={depth + 1} onChange={onChange} />
      ))}
    </>
  );
}

export function TemplatesView() {
  const api = useApi();
  const list = useAsync(() => api.listTemplates(), [api]);
  const [selChoice, setSelId] = useState<string | null>(null);
  const [draftState, setDraft] = useState<Template | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const templates = list.data?.templates ?? [];
  const draft = draftState ?? templates[0] ?? null;
  const selId = selChoice ?? draft?.id ?? null;

  if (!draft)
    return (
      <div className="page">{list.loading ? <Loading /> : <ErrorNote error={list.error} />}</div>
    );

  const change = (id: string, fn: (n: TemplateNode) => TemplateNode | null) => {
    setDraft({ ...draft, tree: mapTree(draft.tree, id, fn) });
  };
  const save = (asCopy: boolean) => {
    const id = asCopy ? `custom-${String(Date.now())}` : draft.id;
    const { kind, name, rootPattern, tree, fileNamePattern } = draft;
    api
      .putTemplate(id, {
        kind,
        name: asCopy ? `${name} (copy)` : name,
        rootPattern,
        tree,
        fileNamePattern,
      })
      .then(
        (t) => {
          setDraft(t);
          setSelId(t.id);
          setSaved(`Saved ${t.name}`);
          setError(null);
          list.reload();
        },
        (e: unknown) => {
          setError(errorText(e));
        },
      );
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>Templates</h1>
        <span className="muted">
          Folder structure and file naming. Built-ins are read-only; save a copy to customise.
        </span>
      </div>
      <ErrorNote error={error} />
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '240px minmax(0,1fr) minmax(0,1fr)',
          gap: 16,
        }}
      >
        <div className="panel">
          {templates.map((t) => (
            <div
              key={t.id}
              className="pick"
              style={{ gridTemplateColumns: '1fr auto' }}
              aria-current={t.id === selId}
              onClick={() => {
                setSelId(t.id);
                setDraft(t);
                setSaved(null);
              }}
            >
              <div>
                <strong>{t.name}</strong>
                <div className="faint mono" style={{ fontSize: 11 }}>
                  {t.kind}
                </div>
              </div>
              {t.builtin && <span className="tag">built-in</span>}
            </div>
          ))}
        </div>
        <div className="panel">
          <div className="panel-head">
            <h2>Editor</h2>
            <span className="spacer" />
            {saved && <span className="faint">{saved}</span>}
          </div>
          <div className="panel-body stack" style={{ gap: 10 }}>
            <label className="field">
              <span>Name</span>
              <input
                className="input"
                value={draft.name}
                disabled={draft.builtin}
                onChange={(e) => {
                  setDraft({ ...draft, name: e.target.value });
                }}
              />
            </label>
            <label className="field">
              <span>Project folder</span>
              <input
                className="input mono"
                value={draft.rootPattern}
                disabled={draft.builtin}
                onChange={(e) => {
                  setDraft({ ...draft, rootPattern: e.target.value });
                }}
              />
            </label>
            <div className="field">
              <span>Folders</span>
              <div className="tree" style={{ border: '1px solid var(--line)', borderRadius: 4 }}>
                {draft.tree.map((n) => (
                  <NodeEditor key={n.id} node={n} depth={0} onChange={change} />
                ))}
              </div>
              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => {
                  setDraft({ ...draft, tree: [...draft.tree, newNode()] });
                }}
              >
                + top-level folder
              </button>
            </div>
            <label className="field">
              <span>File name (when renaming is on)</span>
              <input
                className="input mono"
                value={draft.fileNamePattern}
                onChange={(e) => {
                  setDraft({ ...draft, fileNamePattern: e.target.value });
                }}
              />
            </label>
            <div className="row wrap">
              {TEMPLATE_TOKENS.map((t) => (
                <span key={t} className="tag">
                  {t}
                </span>
              ))}
            </div>
          </div>
          <div className="panel-body row" style={{ borderTop: '1px solid var(--line-2)' }}>
            {!draft.builtin && (
              <button
                className="btn btn-dark"
                onClick={() => {
                  save(false);
                }}
              >
                Save
              </button>
            )}
            <button
              className="btn"
              onClick={() => {
                save(true);
              }}
            >
              Save as copy
            </button>
          </div>
        </div>
        <div className="panel">
          <div className="panel-head">
            <h2>Preview</h2>
          </div>
          <pre
            className="panel-body mono"
            style={{ margin: 0, fontSize: 12, lineHeight: 1.6, overflow: 'auto' }}
            data-testid="template-preview"
          >
            {[
              `${renderPattern(draft.rootPattern)}/`,
              ...previewLines(draft.tree, 1),
              `  …/${renderPattern(draft.fileNamePattern)}`,
              '  _DIT/',
              '  ascmhl/',
            ].join('\n')}
          </pre>
        </div>
      </div>
    </div>
  );
}
