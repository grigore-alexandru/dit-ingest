import { throwIfAborted } from './errors.js';
import type { HashPool, SlotPool } from './hash-pool.js';
import type { IoHandle, IoProvider } from './io.js';

export interface VerifyResult {
  xxh128: string;
  sizeBytes: number;
  /** The re-read bypassed the OS page cache. */
  cacheBypassed: boolean;
}

/**
 * Independent re-read of a written file (step 7): uncached where the OS allows, large blocks, hashed in a
 * worker, read of block N+1 overlapping the hash of block N.
 */
export async function hashFileUncached(
  io: IoProvider,
  hashes: HashPool,
  slots: SlotPool,
  path: string,
  signal: AbortSignal,
): Promise<VerifyResult> {
  const h: IoHandle = await io.open(path, 'r', { noCache: true });
  const stream = hashes.stream();
  const inflight = new Set<Promise<void>>();
  try {
    let pos = 0;
    for (;;) {
      throwIfAborted(signal);
      const slot = await slots.acquire();
      let n: number;
      try {
        n = await h.read(slot.buf, slot.size, pos);
      } catch (e) {
        slots.release(slot);
        throw e;
      }
      if (n === 0) {
        slots.release(slot);
        break;
      }
      const p = stream.update(slot, n).finally(() => {
        slots.release(slot);
        inflight.delete(p);
      });
      p.catch(() => undefined);
      inflight.add(p);
      pos += n;
      if (n < slot.size) break;
    }
    await Promise.all(inflight);
    return { xxh128: await stream.digest(), sizeBytes: pos, cacheBypassed: h.cacheBypassed };
  } catch (e) {
    await Promise.allSettled([...inflight]);
    stream.dispose();
    throw e;
  } finally {
    await h.close();
  }
}
