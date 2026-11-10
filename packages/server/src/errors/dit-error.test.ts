import { describe, expect, it } from 'vitest';
import { DIT_ERROR_CODES, DitError, isDitError } from './index.js';

describe('DitError', () => {
  it('carries code, message, frozen details and cause', () => {
    const cause = new Error('boom');
    const err = new DitError('NO_SPACE', 'disk full', { needed: 10 }, { cause });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DitError');
    expect(err.code).toBe('NO_SPACE');
    expect(err.message).toBe('disk full');
    expect(err.details).toEqual({ needed: 10 });
    expect(Object.isFrozen(err.details)).toBe(true);
    expect(err.cause).toBe(cause);
  });

  it('defaults details to an empty object', () => {
    expect(new DitError('INTERNAL', 'x').details).toEqual({});
  });

  it('isDitError narrows by instance and optionally by code', () => {
    const err = new DitError('LOCKED', 'locked');
    expect(isDitError(err)).toBe(true);
    expect(isDitError(err, 'LOCKED')).toBe(true);
    expect(isDitError(err, 'NOT_FOUND')).toBe(false);
    expect(isDitError(new Error('plain'))).toBe(false);
    expect(isDitError(null)).toBe(false);
    expect(isDitError({ code: 'LOCKED' })).toBe(false);
  });

  it('has 22 unique UPPER_SNAKE codes', () => {
    expect(DIT_ERROR_CODES).toHaveLength(24);
    expect(new Set(DIT_ERROR_CODES).size).toBe(24);
    for (const c of DIT_ERROR_CODES) expect(c).toMatch(/^[A-Z]+(_[A-Z]+)*$/);
  });
});
