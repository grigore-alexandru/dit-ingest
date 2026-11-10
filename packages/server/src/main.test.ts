import { describe, expect, it } from 'vitest';
import { startServer } from './main.js';

describe('startServer', () => {
  it('is a function', () => {
    expect(typeof startServer).toBe('function');
  });

  it('resolves', async () => {
    await expect(startServer()).resolves.toBeUndefined();
  });
});
