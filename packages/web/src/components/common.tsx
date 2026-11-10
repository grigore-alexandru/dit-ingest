import { useEffect, useState, type DependencyList } from 'react';
import { useApi } from '../api/index.js';
import { ApiRequestError } from '../api/client.js';

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  setData: (d: T) => void;
}

/** Runs an async loader on mount / dep change; ignores results of superseded runs. */
export function useAsync<T>(load: () => Promise<T>, deps: DependencyList): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    load()
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => {
        if (alive) setError(errorText(e));
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- caller supplies deps
  }, [...deps, nonce]);
  return {
    data,
    error,
    loading: data === null && error === null,
    reload: () => {
      setNonce((n) => n + 1);
    },
    setData,
  };
}

export function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) return `${e.code}: ${e.message}`;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function ErrorNote({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div
      className="panel"
      role="alert"
      style={{ borderColor: 'var(--accent)', padding: '8px 12px', marginBottom: 12 }}
    >
      <span className="accent">■</span> {error}
    </div>
  );
}

export function Loading() {
  return <div className="empty">Loading…</div>;
}

/** Thumbnail fetched through the authenticated API (img tags cannot send the bearer header). */
export function Thumb({ id, large, alt }: { id: string | null; large?: boolean; alt?: string }) {
  const api = useApi();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (id === null || typeof URL.createObjectURL !== 'function') return;
    let alive = true;
    let created: string | null = null;
    api
      .thumbnail(id)
      .then((blob) => {
        if (!alive) return;
        created = URL.createObjectURL(blob);
        setUrl(created);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [api, id]);
  const cls = large ? 'thumb thumb-lg' : 'thumb';
  return url ? (
    <img className={cls} src={url} alt={alt ?? ''} />
  ) : (
    <div className={cls} aria-hidden />
  );
}

export function Bar({ fraction, accent }: { fraction: number; accent?: boolean }) {
  return (
    <div className={accent ? 'bar accent' : 'bar'}>
      <i style={{ width: `${String(Math.max(0, Math.min(1, fraction)) * 100)}%` }} />
    </div>
  );
}
