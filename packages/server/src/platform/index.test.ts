import { describe, expect, it } from 'vitest';
import { getPlatformProvider } from './index.js';

describe('getPlatformProvider', () => {
  it('returns a provider for darwin and win32 (cached for the running OS)', () => {
    for (const p of ['darwin', 'win32'] as const) {
      const prov = getPlatformProvider(p);
      expect(typeof prov.listVolumes).toBe('function');
      expect(typeof prov.eject).toBe('function');
    }
    if (process.platform === 'darwin' || process.platform === 'win32') {
      expect(getPlatformProvider()).toBe(getPlatformProvider());
    }
  });

  it('throws DEPENDENCY_MISSING on other platforms', () => {
    expect(() => getPlatformProvider('linux')).toThrow(
      expect.objectContaining({ code: 'DEPENDENCY_MISSING' }) as Error,
    );
  });
});
