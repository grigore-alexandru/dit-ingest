import type { DitErrorCode } from './codes.js';

/** Typed application error: a stable machine-readable `code` plus structured `details`. */
export class DitError extends Error {
  readonly code: DitErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: DitErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'DitError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export function isDitError(e: unknown, code?: DitErrorCode): e is DitError {
  return e instanceof DitError && (code === undefined || e.code === code);
}
