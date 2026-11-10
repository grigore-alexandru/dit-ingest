import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeClock } from '../clock/index.js';
import { resolveAppPaths, type AppPaths } from '../config/index.js';
import { createLogger, logDecision } from './index.js';

let tmp: string;
let paths: AppPaths;

beforeEach(async () => {
  tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-log-'));
  paths = resolveAppPaths({ env: { DIT_DATA_DIR: tmp } });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function readLines(file: string): Promise<Record<string, unknown>[]> {
  const text = await fs.readFile(file, 'utf8');
  return text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('file logger', () => {
  it('writes JSON lines with UTC ISO time into dit-<UTC date>.log', async () => {
    const clock = createFakeClock(Date.UTC(2026, 9, 5, 12, 30, 15, 123));
    const log = createLogger({ paths, clock });
    log.info({ files: 3 }, 'copied');
    log.debug({ hidden: true }, 'below level');
    await log.flush();

    expect(await fs.readdir(paths.logsDir)).toEqual(['dit-2026-10-05.log']);
    const lines = await readLines(nodePath.join(paths.logsDir, 'dit-2026-10-05.log'));
    expect(lines).toEqual([
      { level: 'info', time: '2026-10-05T12:30:15.123Z', files: 3, msg: 'copied' },
    ]);
  });

  it('rotates by UTC day', async () => {
    const clock = createFakeClock(Date.UTC(2026, 9, 5, 23, 59, 59));
    const log = createLogger({ paths, clock });
    log.info({}, 'before midnight');
    clock.advance(2000);
    log.info({}, 'after midnight');
    await log.flush();

    expect((await fs.readdir(paths.logsDir)).sort()).toEqual([
      'dit-2026-10-05.log',
      'dit-2026-10-06.log',
    ]);
    expect((await readLines(nodePath.join(paths.logsDir, 'dit-2026-10-05.log')))[0]?.msg).toBe(
      'before midnight',
    );
    expect((await readLines(nodePath.join(paths.logsDir, 'dit-2026-10-06.log')))[0]?.msg).toBe(
      'after midnight',
    );
  });

  it('appends to an existing day file across logger instances', async () => {
    const clock = createFakeClock(Date.UTC(2026, 0, 2));
    createLogger({ paths, clock }).info({}, 'one');
    createLogger({ paths, clock }).info({}, 'two');
    expect(await readLines(nodePath.join(paths.logsDir, 'dit-2026-01-02.log'))).toHaveLength(2);
  });

  it('child loggers add bindings; level option filters', async () => {
    const clock = createFakeClock(Date.UTC(2026, 0, 2));
    const log = createLogger({ paths, clock, level: 'warn' });
    log.child({ sessionId: 's1' }).warn({ a: 1 }, 'w');
    log.info({}, 'dropped');
    const lines = await readLines(nodePath.join(paths.logsDir, 'dit-2026-01-02.log'));
    expect(lines).toEqual([
      { level: 'warn', time: '2026-01-02T00:00:00.000Z', sessionId: 's1', a: 1, msg: 'w' },
    ]);
  });
});

describe('memory logger', () => {
  it('captures records and creates no files', async () => {
    const clock = createFakeClock(Date.UTC(2026, 0, 2));
    const log = createLogger({ paths, clock, destination: 'memory' });
    log.error({ code: 'NO_SPACE' }, 'oops');
    await log.flush();
    expect(log.memoryRecords?.()).toEqual([
      { level: 'error', time: '2026-01-02T00:00:00.000Z', code: 'NO_SPACE', msg: 'oops' },
    ]);
    await expect(fs.readdir(paths.logsDir)).rejects.toThrow();
  });
});

describe('logDecision', () => {
  it('logs a structured decision event stamped by the clock', () => {
    const clock = createFakeClock(Date.UTC(2026, 9, 5, 4, 0, 0));
    const log = createLogger({ paths, clock, destination: 'memory' });
    logDecision(
      log,
      {
        kind: 'decision',
        sessionId: 's1',
        subject: 'card A',
        decision: 'skip proxies',
        reason: 'config',
        data: { n: 2 },
      },
      clock,
    );
    logDecision(
      log,
      { kind: 'problem', subject: 'card A', decision: 'retry', reason: 'read error' },
      clock,
    );
    const [a, b] = log.memoryRecords?.() ?? [];
    expect(a).toMatchObject({
      level: 'info',
      kind: 'decision',
      sessionId: 's1',
      subject: 'card A',
      decision: 'skip proxies',
      reason: 'config',
      data: { n: 2 },
      atUtc: '2026-10-05T04:00:00.000Z',
    });
    expect(b).toMatchObject({ level: 'warn', kind: 'problem' });
  });
});
