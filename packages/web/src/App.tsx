import { useEffect, useState } from 'react';
import { useBackend } from './api/index.js';
import { DisconnectedBanner, SingleCopyBanner, Toasts } from './components/Banners.js';
import { useRoute } from './lib/router.js';
import { useEngine } from './state/engine.js';
import { IngestView } from './views/IngestView.js';
import { LiveView } from './views/LiveView.js';
import { PlanView } from './views/PlanView.js';
import { RegistryView } from './views/RegistryView.js';
import { HistoryView, ReportDetailView, ReportsView } from './views/ReportsView.js';
import { SyncView } from './views/SyncView.js';
import { TemplatesView } from './views/TemplatesView.js';

const NAV = [
  ['live', 'Live'],
  ['ingest', 'Ingest'],
  ['templates', 'Templates'],
  ['sync', 'Sync'],
  ['reports', 'Reports'],
  ['history', 'History'],
  ['registry', 'Registry'],
] as const;

type Theme = 'system' | 'light' | 'dark';

function readTheme(): Theme {
  try {
    const t = localStorage.getItem('dit-theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('dit-theme', theme);
    } catch {
      // storage unavailable: theme still applies for this session
    }
  }, [theme]);
  return [
    theme,
    () => {
      setTheme((t) => (t === 'system' ? 'light' : t === 'light' ? 'dark' : 'system'));
    },
  ];
}

function MockControls() {
  const { mock } = useBackend();
  const { connection } = useEngine();
  if (!mock) return null;
  return (
    <span className="row">
      <span className="tag">mock</span>
      {connection === 'open' ? (
        <button
          className="btn btn-sm"
          onClick={() => {
            mock.simulateDisconnect();
          }}
        >
          Drop engine
        </button>
      ) : (
        <button
          className="btn btn-sm"
          onClick={() => {
            mock.simulateReconnect();
          }}
        >
          Restore engine
        </button>
      )}
    </span>
  );
}

function Page({ route }: { route: string[] }) {
  const [head, id] = route;
  switch (head) {
    case 'ingest':
      return <IngestView />;
    case 'plan':
      return id ? (
        <PlanView planId={id} />
      ) : (
        <div className="page empty">
          Build a plan from <a href="#/ingest">Ingest</a>.
        </div>
      );
    case 'templates':
      return <TemplatesView />;
    case 'sync':
      return <SyncView />;
    case 'reports':
      return id ? <ReportDetailView sessionId={id} /> : <ReportsView />;
    case 'history':
      return <HistoryView />;
    case 'registry':
      return <RegistryView />;
    default:
      return <LiveView />;
  }
}

export function App() {
  const route = useRoute();
  const { connection, singleCopy } = useEngine();
  const [theme, cycleTheme] = useTheme();
  const head = route[0] === 'plan' ? 'ingest' : route[0];
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          DIT Ingest
        </div>
        <nav className="nav">
          {NAV.map(([key, label]) => (
            <a key={key} href={`#/${key}`} aria-current={head === key ? 'page' : undefined}>
              {label}
            </a>
          ))}
        </nav>
        <div className="topbar-right">
          <MockControls />
          <span className="conn" data-state={connection}>
            <span className="conn-dot" />
            {connection === 'open'
              ? 'Engine connected'
              : connection === 'connecting'
                ? 'Connecting…'
                : 'Disconnected'}
          </span>
          <button className="btn btn-sm btn-ghost" onClick={cycleTheme} title="Theme">
            {theme === 'system' ? 'Auto' : theme === 'light' ? 'Light' : 'Dark'}
          </button>
        </div>
      </header>
      <div>
        <DisconnectedBanner connection={connection} />
        {singleCopy && <SingleCopyBanner files={singleCopy.files} bytes={singleCopy.bytes} />}
      </div>
      <main className="main">
        <Page route={route} />
      </main>
      <Toasts />
    </div>
  );
}
