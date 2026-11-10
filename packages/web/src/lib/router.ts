import { useSyncExternalStore } from 'react';

/** Minimal hash router: "#/plan/abc" → ["plan", "abc"]. */
function subscribe(fn: () => void): () => void {
  window.addEventListener('hashchange', fn);
  return () => {
    window.removeEventListener('hashchange', fn);
  };
}

const read = () => window.location.hash;

export function useRoute(): string[] {
  const hash = useSyncExternalStore(subscribe, read, () => '');
  return parseRoute(hash);
}

export function parseRoute(hash: string): string[] {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  return parts.length ? parts : ['live'];
}

export function navigate(path: string): void {
  window.location.hash = path.startsWith('#') ? path : `#${path}`;
}
