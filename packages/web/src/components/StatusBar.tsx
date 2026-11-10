import type { JobState } from '@dit/shared';
import {
  formatBytes,
  formatCount,
  formatDuration,
  formatPercent,
  formatRate,
} from '../lib/format.js';
import type { StatusBarModel } from '../lib/progress.js';

function Stat({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value" data-testid={testId}>
        {children}
      </span>
    </div>
  );
}

export function StatusBar({
  model,
  state,
  onAction,
  disabled,
}: {
  model: StatusBarModel;
  state: JobState;
  onAction?: (a: 'pause' | 'resume' | 'cancel') => void;
  disabled?: boolean;
}) {
  return (
    <div className="statusbar" role="status" aria-label="Job status">
      <Stat label="Files" testId="sb-files">
        {formatCount(model.filesDone)} <small>/ {formatCount(model.filesTotal)}</small>
        {model.filesFailed > 0 && (
          <small className="accent"> · {formatCount(model.filesFailed)} failed</small>
        )}
      </Stat>
      <Stat label="Written" testId="sb-bytes">
        {formatBytes(model.bytesDone)} <small>/ {formatBytes(model.bytesTotal)}</small>
      </Stat>
      <Stat label="Throughput" testId="sb-rate">
        {formatRate(model.bytesPerSec)}
      </Stat>
      <Stat label="Average" testId="sb-avg">
        {formatRate(model.avgBytesPerSec)}
      </Stat>
      <Stat label="ETA" testId="sb-eta">
        {formatDuration(model.etaSec)}
      </Stat>
      <Stat label="Done" testId="sb-pct">
        {formatPercent(model.fraction)}
      </Stat>
      <div className="bar accent" aria-hidden>
        <i style={{ width: `${String(model.fraction * 100)}%` }} />
      </div>
      <div className="row">
        <span className="tag" data-testid="sb-state">
          {state}
        </span>
        {onAction && state === 'running' && (
          <button
            className="btn btn-sm"
            disabled={disabled}
            onClick={() => {
              onAction('pause');
            }}
          >
            Pause
          </button>
        )}
        {onAction && (state === 'paused' || state === 'interrupted') && (
          <button
            className="btn btn-sm"
            disabled={disabled}
            onClick={() => {
              onAction('resume');
            }}
          >
            Resume
          </button>
        )}
        {onAction && (state === 'running' || state === 'paused') && (
          <button
            className="btn btn-sm btn-ghost"
            disabled={disabled}
            onClick={() => {
              onAction('cancel');
            }}
          >
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
