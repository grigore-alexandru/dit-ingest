import fs from 'node:fs';
import nodePath from 'node:path';
import pino from 'pino';
import { systemClock, type Clock } from '../clock/index.js';
import type { AppPaths } from '../config/index.js';

export interface Logger {
  trace(obj: Record<string, unknown>, msg?: string): void;
  debug(obj: Record<string, unknown>, msg?: string): void;
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

export type AppLogger = Logger & {
  flush(): Promise<void>;
  memoryRecords?(): readonly Record<string, unknown>[];
};

/**
 * Appends JSON lines to `<logsDir>/dit-YYYY-MM-DD.log`, switching file when the UTC date changes.
 * Writes are synchronous so a crash never loses an already-logged line.
 */
class DailyFileStream {
  private fd: number | undefined;
  private currentDate = '';

  constructor(
    private readonly logsDir: string,
    private readonly clock: Clock,
  ) {
    fs.mkdirSync(logsDir, { recursive: true });
  }

  write(line: string): void {
    const date = this.clock.nowUtcIso().slice(0, 10);
    if (this.fd === undefined || date !== this.currentDate) {
      if (this.fd !== undefined) fs.closeSync(this.fd);
      this.fd = fs.openSync(nodePath.join(this.logsDir, `dit-${date}.log`), 'a');
      this.currentDate = date;
    }
    fs.writeSync(this.fd, line);
  }
}

function wrap(p: pino.Logger): Logger {
  return {
    trace: (obj, msg) => {
      p.trace(obj, msg);
    },
    debug: (obj, msg) => {
      p.debug(obj, msg);
    },
    info: (obj, msg) => {
      p.info(obj, msg);
    },
    warn: (obj, msg) => {
      p.warn(obj, msg);
    },
    error: (obj, msg) => {
      p.error(obj, msg);
    },
    child: (bindings) => wrap(p.child(bindings)),
  };
}

export function createLogger(opts: {
  paths: AppPaths;
  level?: string;
  destination?: 'file' | 'memory';
  clock?: Clock;
}): AppLogger {
  const clock = opts.clock ?? systemClock;
  const records: Record<string, unknown>[] = [];
  const memory = opts.destination === 'memory';

  const stream = memory
    ? {
        write(line: string): void {
          records.push(JSON.parse(line) as Record<string, unknown>);
        },
      }
    : new DailyFileStream(opts.paths.logsDir, clock);

  const root = pino(
    {
      level: opts.level ?? 'info',
      base: null,
      timestamp: () => `,"time":"${clock.nowUtcIso()}"`,
      formatters: { level: (label) => ({ level: label }) },
    },
    stream,
  );

  const logger: AppLogger = {
    ...wrap(root),
    flush: () => Promise.resolve(),
  };
  if (memory) logger.memoryRecords = () => records;
  return logger;
}
