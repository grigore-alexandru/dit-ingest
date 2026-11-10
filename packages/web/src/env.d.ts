/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" = run against the in-browser mock engine (src/mock). */
  readonly VITE_MOCK?: string;
}

interface Window {
  /** Injected by the engine into the served index.html. */
  __DIT_TOKEN__?: string;
  /** Mock engine handle for demos (only when VITE_MOCK=1). */
  __ditMock?: import('./mock/server.js').MockEngine;
}
