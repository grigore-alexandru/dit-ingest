import { describe, expect, it } from 'vitest';
import { createFakeClock, systemClock } from './index.js';

describe('systemClock', () => {
  it('reports UTC ISO time close to Date.now()', () => {
    const iso = systemClock.nowUtcIso();
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.parse(iso) - systemClock.nowMs())).toBeLessThan(1000);
  });

  it('monotonicMs never goes backwards and sleep waits', async () => {
    const a = systemClock.monotonicMs();
    await systemClock.sleep(15);
    expect(systemClock.monotonicMs() - a).toBeGreaterThanOrEqual(10);
  });
});

describe('createFakeClock', () => {
  it('starts at the given time and advances wall and monotonic time', () => {
    const c = createFakeClock(Date.UTC(2026, 9, 1, 3, 59, 0));
    expect(c.nowUtcIso()).toBe('2026-10-01T03:59:00.000Z');
    expect(c.monotonicMs()).toBe(0);
    c.advance(61_000);
    expect(c.nowUtcIso()).toBe('2026-10-01T04:00:01.000Z');
    expect(c.monotonicMs()).toBe(61_000);
    expect(c.nowMs()).toBe(Date.UTC(2026, 9, 1, 4, 0, 1));
  });

  it('sleep resolves only once enough time has been advanced', async () => {
    const c = createFakeClock(0);
    let woke = 0;
    const p1 = c.sleep(100).then(() => woke++);
    const p2 = c.sleep(300).then(() => woke++);
    await Promise.resolve();
    expect(woke).toBe(0);
    c.advance(99);
    await Promise.resolve();
    expect(woke).toBe(0);
    c.advance(1);
    await p1;
    expect(woke).toBe(1);
    c.advance(200);
    await p2;
    expect(woke).toBe(2);
  });

  it('sleep(0) resolves immediately and negative advance throws', async () => {
    const c = createFakeClock(0);
    await c.sleep(0);
    expect(() => {
      c.advance(-1);
    }).toThrow(RangeError);
  });
});
