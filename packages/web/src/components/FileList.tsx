import type { FileProgress } from '@dit/shared';
import { useMemo, useState } from 'react';
import { formatBytes } from '../lib/format.js';
import { isProblem, sortFiles } from '../lib/progress.js';

const FILTERS = ['all', 'active', 'problems', 'pending', 'verified'] as const;
type Filter = (typeof FILTERS)[number];

function matches(f: FileProgress, filter: Filter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'active':
      return f.status === 'Copying' || f.status === 'Verifying';
    case 'problems':
      return isProblem(f.status) || f.retries > 0;
    case 'pending':
      return f.status === 'Pending';
    case 'verified':
      return f.status === 'Verified';
  }
}

const MAX_ROWS = 400;

/** Per-file status list; one glyph per destination after the name. */
export function FileList({
  files,
  destNames,
}: {
  files: ReadonlyMap<string, FileProgress>;
  destNames: Record<string, string>;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const rows = useMemo(
    () => sortFiles([...files.values()].filter((f) => matches(f, filter))),
    [files, filter],
  );
  return (
    <>
      <div className="side-head">
        <h2>Files</h2>
        <span className="spacer" style={{ flex: 1 }} />
        <select
          className="input"
          style={{ height: 24 }}
          value={filter}
          aria-label="Filter files"
          onChange={(e) => {
            setFilter(e.target.value as Filter);
          }}
        >
          {FILTERS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </div>
      <div className="filelist" data-testid="filelist">
        {rows.length === 0 && <div className="empty">No files</div>}
        {rows.slice(0, MAX_ROWS).map((f) => (
          <div className="filerow" key={f.fileId} title={f.error ?? f.name}>
            <span className="glyph" data-s={f.status} aria-label={f.status} />
            <span className="name">
              {f.name}
              {f.retries > 0 && <span className="faint"> · retry {String(f.retries)}</span>}
            </span>
            <span className="row">
              <span className="faint mono" style={{ fontSize: 11 }}>
                {formatBytes(f.sizeBytes)}
              </span>
              <span className="dests">
                {f.destinations.map((d) => (
                  <span
                    key={d.driveId}
                    className="glyph"
                    data-s={d.status}
                    title={`${destNames[d.driveId] ?? d.driveId}: ${d.status}`}
                  />
                ))}
              </span>
            </span>
          </div>
        ))}
        {rows.length > MAX_ROWS && (
          <div className="empty">+ {String(rows.length - MAX_ROWS)} more</div>
        )}
      </div>
    </>
  );
}
