import type { ReportSummary } from '@dit/shared';
import { useState } from 'react';
import { useApi } from '../api/index.js';
import { ErrorNote, Loading, useAsync } from '../components/common.js';
import { formatBytes, formatCount, formatIso, formatOffset, formatRate } from '../lib/format.js';
import { navigate } from '../lib/router.js';

export function OutcomeTag({ outcome }: { outcome: ReportSummary['outcome'] }) {
  const strong = outcome === 'errors' || outcome === 'unbalanced';
  return (
    <span className={strong ? 'tag tag-accent' : outcome === 'ok' ? 'tag tag-solid' : 'tag'}>
      {outcome}
    </span>
  );
}

export function SessionTable({ rows }: { rows: ReportSummary[] }) {
  if (rows.length === 0) return <div className="empty">No sessions</div>;
  return (
    <table className="table">
      <thead>
        <tr>
          <th>Started</th>
          <th>Project</th>
          <th>Cards</th>
          <th>Drives</th>
          <th className="r">Files</th>
          <th className="r">Size</th>
          <th>Outcome</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.sessionId}
            className="clickable"
            onClick={() => {
              navigate(`/reports/${r.sessionId}`);
            }}
          >
            <td className="num">{formatIso(r.startedAt)}</td>
            <td>{r.projectName}</td>
            <td className="mono">{r.cards.join(', ')}</td>
            <td className="muted">{r.drives.join(' · ')}</td>
            <td className="r num">{formatCount(r.files)}</td>
            <td className="r num">{formatBytes(r.bytes)}</td>
            <td>
              <OutcomeTag outcome={r.outcome} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ReportsView() {
  const api = useApi();
  const reports = useAsync(() => api.listReports(), [api]);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Reports</h1>
        <span className="muted">
          One report per session (HTML, PDF and JSON in the project&apos;s _DIT/Reports).
        </span>
      </div>
      <ErrorNote error={reports.error} />
      <div className="panel">
        {reports.data ? <SessionTable rows={reports.data.reports} /> : <Loading />}
      </div>
    </div>
  );
}

export function HistoryView() {
  const api = useApi();
  const [q, setQ] = useState('');
  const history = useAsync(() => api.getHistory({ q }), [api, q]);
  return (
    <div className="page">
      <div className="page-head">
        <h1>History</h1>
        <span className="spacer" />
        <input
          className="input"
          style={{ width: 320 }}
          placeholder="Search project, card, drive, file…"
          value={q}
          aria-label="Search history"
          onChange={(e) => {
            setQ(e.target.value);
          }}
        />
      </div>
      <ErrorNote error={history.error} />
      <div className="panel">
        {history.data ? <SessionTable rows={history.data.sessions} /> : <Loading />}
      </div>
    </div>
  );
}

export function ReportDetailView({ sessionId }: { sessionId: string }) {
  const api = useApi();
  const r = useAsync(() => api.getReport(sessionId), [api, sessionId]);
  const rep = r.data;
  if (!rep)
    return <div className="page">{r.loading ? <Loading /> : <ErrorNote error={r.error} />}</div>;
  const unbalanced = rep.accounting.some((a) => !a.balanced);
  return (
    <div className="page">
      <div className="page-head">
        <h1>{rep.projectName}</h1>
        <OutcomeTag outcome={rep.outcome} />
        <span className="spacer" />
        <span className="faint num">
          {formatIso(rep.startedAt)} → {formatIso(rep.endedAt)}
        </span>
      </div>
      {unbalanced && (
        <div className="banner banner-accent" style={{ marginBottom: 16 }}>
          Card accounting does not close — this report is red.
        </div>
      )}
      <div className="grid-2">
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h2>Narrative</h2>
            </div>
            <p className="panel-body" style={{ margin: 0 }}>
              {rep.narrative}
            </p>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Summary</h2>
            </div>
            <dl className="panel-body kv num">
              <dt>Copied</dt>
              <dd>
                {formatCount(rep.summary.copiedFiles)} files ·{' '}
                {formatBytes(rep.summary.copiedBytes)}
              </dd>
              <dt>Already present</dt>
              <dd>{rep.summary.alreadyPresent}</dd>
              <dt>Duplicates</dt>
              <dd>{rep.summary.duplicates}</dd>
              <dt>Excluded</dt>
              <dd>
                {rep.summary.excluded.map((e) => `${String(e.files)} ${e.reason}`).join(' · ')}
              </dd>
              <dt>Errors</dt>
              <dd className={rep.summary.errors ? 'accent' : ''}>{rep.summary.errors}</dd>
              <dt>Retries</dt>
              <dd>{rep.summary.retries}</dd>
            </dl>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Card accounting</h2>
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>Card</th>
                  <th className="r">Total</th>
                  <th className="r">Copied</th>
                  <th className="r">Present</th>
                  <th className="r">Dup.</th>
                  <th className="r">Excl.</th>
                  <th className="r">Failed</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rep.accounting.map((a) => (
                  <tr key={a.cardLabel}>
                    <td className="mono">{a.cardLabel}</td>
                    <td className="r num">{a.cardTotal}</td>
                    <td className="r num">{a.copied}</td>
                    <td className="r num">{a.alreadyPresent}</td>
                    <td className="r num">{a.duplicates}</td>
                    <td className="r num">{a.excluded}</td>
                    <td className="r num">{a.failed + a.unreadable}</td>
                    <td>
                      {a.balanced ? (
                        <span className="tag">balanced</span>
                      ) : (
                        <span className="tag tag-accent">open</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
        <div className="stack">
          <section className="panel">
            <div className="panel-head">
              <h2>Sources</h2>
            </div>
            <table className="table">
              <tbody>
                {rep.sources.map((s) => (
                  <tr key={s.label}>
                    <td className="mono">{s.label}</td>
                    <td className="mono muted">{s.serial}</td>
                    <td className="num">{formatBytes(s.capacityBytes)}</td>
                    <td className="muted">gen {s.generation ?? '—'}</td>
                    <td className="muted">{s.readerName}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Destinations</h2>
            </div>
            <table className="table">
              <tbody>
                {rep.destinations.map((d) => (
                  <tr key={d.driveId}>
                    <td>{d.name}</td>
                    <td className="mono muted">{d.fsType}</td>
                    <td className="num">
                      {formatBytes(d.freeBeforeBytes)} → {formatBytes(d.freeAfterBytes)}
                    </td>
                    <td className="r num">{formatRate(d.avgBytesPerSec)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Integrity · {rep.integrity.algorithm}</h2>
            </div>
            <table className="table">
              <tbody>
                {rep.integrity.levels.map((l) => (
                  <tr key={l.name}>
                    <td>{l.name}</td>
                    <td>
                      {l.result === 'fail' ? (
                        <span className="tag tag-accent">fail</span>
                      ) : (
                        <span className="tag">{l.result}</span>
                      )}
                    </td>
                    <td className="muted">{l.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="panel-body faint mono" style={{ fontSize: 11 }}>
              {rep.integrity.mhlManifests.map((m) => (
                <div key={m}>{m}</div>
              ))}
            </div>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Time corrections</h2>
            </div>
            <table className="table">
              <tbody>
                {rep.timeCorrections.map((t) => (
                  <tr key={t.camera}>
                    <td>{t.camera}</td>
                    <td className="mono">UTC{formatOffset(t.offsetMinutes)}</td>
                    <td className="muted">{t.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      </div>
    </div>
  );
}
