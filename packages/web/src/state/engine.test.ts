import type { ProgressSnapshot, ServerEvent } from '@dit/shared';
import { describe, expect, it } from 'vitest';
import type { ApiClient, EventHandlers, EventStream } from '../api/client.js';
import { EngineStore } from './engine.js';

class FakeStream implements EventStream {
  handlers: EventHandlers | null = null;
  connect(h: EventHandlers) {
    this.handlers = h;
    return () => {
      this.handlers = null;
    };
  }
}

const api = { getStatus: () => Promise.reject(new Error('offline')) } as unknown as ApiClient;

function progress(seq: number, at: string, bytesDone: number, full = false): ServerEvent {
  const snapshot: ProgressSnapshot = {
    jobId: 'job-1' as ProgressSnapshot['jobId'],
    seq,
    at: at as ProgressSnapshot['at'],
    state: 'running',
    totals: { files: 2, filesVerified: 0, filesFailed: 0, bytes: 1000, bytesDone },
    bytesPerSec: 10,
    sources: [],
    destinations: [],
    full,
    files: [
      {
        fileId: 'f1',
        name: 'a',
        sourceVolumeKey: 'k',
        sizeBytes: 1,
        status: full ? 'Pending' : 'Copying',
        destinations: [],
        retries: 0,
        error: null,
      },
    ],
  };
  return { type: 'job.progress', seq, at: at as ProgressSnapshot['at'], snapshot };
}

describe('EngineStore', () => {
  it('applies progress, ignores stale snapshots and feeds the rate window', () => {
    const stream = new FakeStream();
    const store = new EngineStore(api, stream);
    store.start();
    stream.handlers?.onState('open');
    store.apply(progress(1, '2026-11-09T10:00:00.000Z', 0, true));
    store.apply(progress(3, '2026-11-09T10:00:02.000Z', 200));
    store.apply(progress(2, '2026-11-09T10:00:01.000Z', 100)); // out of order → ignored
    const job = store.getState().jobs['job-1'];
    expect(job?.snapshot.seq).toBe(3);
    expect(job?.files.get('f1')?.status).toBe('Copying');
    expect(store.rateWindow('job-1').rate()).toBeCloseTo(100);
  });

  it('drops rate history when the connection is lost (no extrapolation) and reports it', () => {
    const stream = new FakeStream();
    const store = new EngineStore(api, stream);
    store.start();
    stream.handlers?.onState('open');
    store.apply(progress(1, '2026-11-09T10:00:00.000Z', 0, true));
    store.apply(progress(2, '2026-11-09T10:00:02.000Z', 200));
    stream.handlers?.onState('closed');
    expect(store.getState().connection).toBe('closed');
    expect(store.rateWindow('job-1').rate()).toBeNull();
    expect(store.getState().jobs['job-1']?.snapshot.totals.bytesDone).toBe(200); // last known value kept
  });

  it('keeps notifications newest first and updates the single-copy summary', () => {
    const store = new EngineStore(api, new FakeStream());
    const at = '2026-11-09T10:00:00.000Z' as ProgressSnapshot['at'];
    store.apply({
      type: 'notification',
      seq: 1,
      at,
      notification: { id: 'a', level: 'info', kind: 'other', title: 'A', body: '', jobId: null },
    });
    store.apply({
      type: 'notification',
      seq: 2,
      at,
      notification: {
        id: 'b',
        level: 'error',
        kind: 'job-failed',
        title: 'B',
        body: '',
        jobId: null,
      },
    });
    store.apply({ type: 'single-copy', seq: 3, at, summary: { files: 5, bytes: 10, cards: [] } });
    expect(store.getState().notifications.map((n) => n.id)).toEqual(['b', 'a']);
    expect(store.getState().singleCopy?.files).toBe(5);
    store.dismissNotification('b');
    expect(store.getState().notifications.map((n) => n.id)).toEqual(['a']);
  });
});
