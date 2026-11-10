import { createContext, useContext } from 'react';
import { HttpApiClient, type ApiClient, type EventStream } from './client.js';
import { WsEventStream } from './ws.js';

/** Dev controls exposed by the mock engine. */
export interface MockControls {
  simulateDisconnect(): void;
  simulateReconnect(): void;
  readonly isReachable: boolean;
}

export interface Backend {
  api: ApiClient;
  events: EventStream;
  /** Present only in mock mode. */
  mock: MockControls | null;
}

/** Real engine: token injected by the server into index.html. Mock: VITE_MOCK=1 (lazy-loaded chunk). */
export async function createBackend(): Promise<Backend> {
  if (import.meta.env.VITE_MOCK === '1') {
    const { MockEngine } = await import('../mock/server.js');
    const engine = new MockEngine();
    window.__ditMock = engine;
    return { api: engine, events: engine, mock: engine };
  }
  const token = window.__DIT_TOKEN__ ?? '';
  return { api: new HttpApiClient(token), events: new WsEventStream(token), mock: null };
}

export const BackendContext = createContext<Backend | null>(null);

export function useBackend(): Backend {
  const b = useContext(BackendContext);
  if (!b) throw new Error('BackendContext missing');
  return b;
}

export function useApi(): ApiClient {
  return useBackend().api;
}
