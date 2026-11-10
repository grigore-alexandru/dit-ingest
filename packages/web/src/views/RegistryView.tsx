import type { CardRecord } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { DeviceIcon } from '../components/DeviceIcon.js';
import { errorText, ErrorNote, Loading, useAsync } from '../components/common.js';
import { formatBytes, formatCount, formatIso } from '../lib/format.js';
import { useEngine } from '../state/engine.js';

const HEALTH: Record<CardRecord['health'], string> = {
  'safe-to-format': 'safe to format',
  'single-copy': 'single copy',
  errors: 'errors',
  incomplete: 'incomplete',
};

export function RegistryView() {
  const api = useApi();
  const { status } = useEngine();
  const cards = useAsync(() => api.getRegistryCards(), [api]);
  const drives = useAsync(() => api.getRegistryDrives(), [api]);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const eject = (c: CardRecord) => {
    const src = status?.sources.find((s) => s.card?.cardId === c.cardId);
    if (!src) return;
    api.eject({ volumeKey: src.volume.volumeKey }).then(
      (r) => {
        setMsg(r.ejected ? `${c.shortLabel ?? 'Card'} ejected` : `Not ejected: ${r.reason ?? ''}`);
        setError(null);
      },
      (e: unknown) => {
        setError(errorText(e));
      },
    );
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>Registry</h1>
        <span className="muted">
          Every card and drive the engine has seen, identified by ID — never by path or drive
          letter.
        </span>
      </div>
      <ErrorNote error={error ?? cards.error ?? drives.error} />
      {msg && <p className="muted">{msg}</p>}
      <div className="stack">
        <section className="panel">
          <div className="panel-head">
            <h2>Cards</h2>
          </div>
          {cards.data ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Card</th>
                  <th>Serial</th>
                  <th>Cameras</th>
                  <th className="r">Files</th>
                  <th className="r">Size</th>
                  <th className="r">Verified copies</th>
                  <th>Health</th>
                  <th>Last seen</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {cards.data.cards.map((c) => (
                  <tr key={c.cardId}>
                    <td>
                      <strong className="mono">{c.shortLabel}</strong>{' '}
                      <span className="faint">gen {c.generation}</span>
                    </td>
                    <td className="mono muted">{c.serial}</td>
                    <td>{c.cameras.join(', ')}</td>
                    <td className="r num">{formatCount(c.files)}</td>
                    <td className="r num">{formatBytes(c.bytes)}</td>
                    <td className="r num">{c.verifiedCopies}</td>
                    <td>
                      <span
                        className={
                          c.health === 'safe-to-format'
                            ? 'tag tag-solid'
                            : c.health === 'errors' || c.health === 'single-copy'
                              ? 'tag tag-outline-accent'
                              : 'tag'
                        }
                      >
                        {HEALTH[c.health]}
                      </span>
                    </td>
                    <td className="num muted">
                      {c.connected ? 'connected' : formatIso(c.lastSeenAt)}
                    </td>
                    <td className="r">
                      {c.connected && (
                        <button
                          className="btn btn-sm"
                          onClick={() => {
                            eject(c);
                          }}
                        >
                          Eject
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Loading />
          )}
        </section>
        <section className="panel">
          <div className="panel-head">
            <h2>Drives</h2>
          </div>
          {drives.data ? (
            <table className="table">
              <thead>
                <tr>
                  <th />
                  <th>Drive</th>
                  <th>FS</th>
                  <th className="r">Free / capacity</th>
                  <th className="r">Files</th>
                  <th>Projects</th>
                  <th>Last verified</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {drives.data.drives.map((d) => (
                  <tr key={d.driveId}>
                    <td style={{ width: 36 }}>
                      <DeviceIcon kind={d.kind} size={22} />
                    </td>
                    <td>
                      <strong>{d.name}</strong>
                      <div className="faint mono" style={{ fontSize: 11 }}>
                        {d.physicalDiskKey}
                      </div>
                    </td>
                    <td className="mono">{d.fsType}</td>
                    <td className="r num">
                      {formatBytes(d.freeBytes)} / {formatBytes(d.capacityBytes)}
                    </td>
                    <td className="r num">{formatCount(d.files)}</td>
                    <td className="muted">{d.projects.join(' · ')}</td>
                    <td className="num">
                      {formatIso(d.lastVerifiedAt)}{' '}
                      {d.healthCheckDue && (
                        <span className="tag tag-outline-accent">check due</span>
                      )}
                    </td>
                    <td>
                      {d.connected ? (
                        <span className="tag tag-solid">connected</span>
                      ) : (
                        <span className="tag">last seen {formatIso(d.lastSeenAt)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Loading />
          )}
        </section>
      </div>
    </div>
  );
}
