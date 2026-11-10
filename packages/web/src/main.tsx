import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles/app.css';
import './styles/schematic.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BackendContext, createBackend } from './api/index.js';
import { App } from './App.js';
import { EngineContext, EngineStore } from './state/engine.js';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root not found');
}

void createBackend().then((backend) => {
  const store = new EngineStore(backend.api, backend.events);
  store.start();
  createRoot(container).render(
    <StrictMode>
      <BackendContext.Provider value={backend}>
        <EngineContext.Provider value={store}>
          <App />
        </EngineContext.Provider>
      </BackendContext.Provider>
    </StrictMode>,
  );
});
