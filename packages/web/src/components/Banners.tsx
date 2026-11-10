import type { ConnectionState } from '../api/client.js';
import { formatBytes, formatCount } from '../lib/format.js';
import { useEngine, useEngineStore } from '../state/engine.js';

/** Persistent while any file exists in a single verified copy. */
export function SingleCopyBanner({ files, bytes }: { files: number; bytes: number }) {
  if (files <= 0) return null;
  return (
    <div className="banner banner-accent" role="status" data-testid="single-copy-banner">
      <strong>
        {formatCount(files)} {files === 1 ? 'file exists' : 'files exist'} in a single copy
      </strong>
      <span>
        ({formatBytes(bytes)}) — do not format the source until a second verified copy exists.
      </span>
      <span className="spacer" />
      <a href="#/registry">View cards</a>
    </div>
  );
}

export function DisconnectedBanner({ connection }: { connection: ConnectionState }) {
  if (connection === 'open') return null;
  return (
    <div className="banner banner-inverse" role="alert" data-testid="engine-disconnected">
      <strong>Engine disconnected</strong>
      <span>
        {connection === 'connecting' ? 'Reconnecting…' : 'Waiting for the engine.'} Nothing shown is
        live until the connection returns.
      </span>
    </div>
  );
}

export function Toasts() {
  const { notifications } = useEngine();
  const store = useEngineStore();
  return (
    <div className="toast-stack" aria-live="polite">
      {notifications.slice(0, 3).map((n) => (
        <div key={n.id} className="toast" data-level={n.level}>
          <div className="row">
            <strong>{n.title}</strong>
            <span className="spacer" style={{ flex: 1 }} />
            <button
              className="btn btn-sm btn-ghost"
              aria-label="Dismiss"
              onClick={() => {
                store.dismissNotification(n.id);
              }}
            >
              ×
            </button>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            {n.body}
          </div>
        </div>
      ))}
    </div>
  );
}
