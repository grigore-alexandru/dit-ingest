import { describe, expect, it } from 'vitest';
import { runPreflightCli, startServer } from './main.js';

describe('main', () => {
  it('exports the server entry points', () => {
    expect(typeof startServer).toBe('function');
    expect(typeof runPreflightCli).toBe('function');
  });
});
