import fs from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReportInput, SessionReport, WriteGuard } from '@dit/shared';
import { isDitError } from '../errors/index.js';
import {
  attachNarrative,
  buildReport,
  listReports,
  renderHtml,
  renderJson,
  renderPdf,
  reportsDir,
  searchHistory,
  writeReport,
} from './index.js';

function input(over: Partial<ReportInput> = {}): ReportInput {
  const file = (
    n: number,
    status: ReportInput['files'][number]['status'],
    reason?: string,
  ): ReportInput['files'][number] => ({
    sourceId: 'src1',
    path: `DCIM/100/IMG_${String(n)}.ARW`,
    status,
    bytes: 1000,
    ...(reason ? { reason } : {}),
  });
  return {
    session: {
      sessionId: 'S-Brașov',
      projectName: 'Țânțar reușită',
      startedAtUtc: '2026-11-05T14:03:09.000Z',
      finishedAtUtc: '2026-11-05T14:33:09.000Z',
    },
    sources: [
      {
        id: 'src1',
        cardLabel: 'A001',
        serial: 'SN123',
        capacityBytes: 128e9,
        generation: 2,
        reader: 'Sony MRW-G2',
        totalFiles: 6,
      },
    ],
    destinations: [
      {
        id: 'd1',
        drive: 'SSD-Shuttle',
        fileSystem: 'exFAT',
        freeBeforeBytes: 500e9,
        freeAfterBytes: 490e9,
      },
      {
        id: 'd2',
        drive: 'HDD-Backup',
        fileSystem: 'NTFS',
        freeBeforeBytes: 900e9,
        freeAfterBytes: 890e9,
      },
    ],
    files: [
      file(1, 'copied'),
      file(2, 'copied'),
      file(3, 'alreadyPresent'),
      file(4, 'duplicate', 'same hash as IMG_1'),
      file(5, 'excluded', 'proxy SUB'),
      file(6, 'excluded', 'thumbnail'),
    ],
    retries: [],
    timeCorrections: [{ camera: 'A7S3-1', offsetSeconds: -7200, source: 'user' }],
    integrity: {
      hashAlgorithm: 'xxh128',
      mhlFiles: ['0001_A001_2026-11-05_140309Z.mhl'],
      verifications: [
        { level: 'post-copy', result: 'pass', filesChecked: 2, filesFailed: 0 },
        { level: 'cold', result: 'pass', filesChecked: 2, filesFailed: 0 },
      ],
    },
    timings: [
      { destinationId: 'd1', bytes: 2e9, durationMs: 10_000 },
      { destinationId: 'd2', bytes: 2e9, durationMs: 20_000 },
    ],
    events: [],
    ...over,
  };
}

function fail(): never {
  throw new Error('fixture');
}

describe('buildReport accounting and status', () => {
  it('green when sum closes and everything verified', () => {
    const r = buildReport(input());
    expect(r.accounting).toMatchObject({
      total: 6,
      sum: 6,
      closes: true,
      copied: 2,
      alreadyPresent: 1,
      duplicates: 1,
      excluded: 2,
    });
    expect(r.status).toBe('green');
    expect(r.statusReasons).toEqual([]);
    expect(r.timings.perDrive.map((d) => [d.drive, d.avgBytesPerSecond])).toEqual([
      ['SSD-Shuttle', 200_000_000],
      ['HDD-Backup', 100_000_000],
    ]);
    expect(r.destinations[0]?.usedBytes).toBe(10e9);
    expect(r.exclusions).toHaveLength(2);
  });

  it('red when the sum does not close', () => {
    const base = input();
    const r = buildReport({ ...base, files: base.files.slice(0, 5) });
    expect(r.accounting.closes).toBe(false);
    expect(r.status).toBe('red');
    expect(r.statusReasons[0]).toContain('does not close');
  });

  it('red on failed/unreadable files and failed verification; yellow on retries/problems/skips', () => {
    const base = input();
    const failedFile = base.files[5] ?? fail();
    const failed = buildReport({
      ...base,
      files: [...base.files.slice(0, 5), { ...failedFile, status: 'failed', reason: 'io' }],
    });
    expect(failed.status).toBe('red');
    expect(failed.problemFiles).toEqual([
      { path: failedFile.path, status: 'failed', reason: 'io' },
    ]);

    const badVerify = buildReport({
      ...base,
      integrity: {
        ...base.integrity,
        verifications: [{ level: 'cold', result: 'fail', filesChecked: 2, filesFailed: 1 }],
      },
    });
    expect(badVerify.status).toBe('red');

    const retried = buildReport({
      ...base,
      retries: [{ path: 'x', attempts: 2, outcome: 'succeeded' }],
    });
    expect(retried.status).toBe('yellow');
    const skipped = buildReport({
      ...base,
      integrity: {
        ...base.integrity,
        verifications: [{ level: 'cold', result: 'skipped', filesChecked: 0, filesFailed: 0 }],
      },
    });
    expect(skipped.status).toBe('yellow');
    const problem = buildReport({
      ...base,
      events: [
        {
          kind: 'problem',
          subject: 's',
          decision: 'd',
          reason: 'r',
          atUtc: '2026-11-05T14:10:00.000Z',
        },
      ],
    });
    expect(problem.status).toBe('yellow');
  });

  it('is deterministic', () => {
    expect(renderJson(buildReport(input()))).toBe(renderJson(buildReport(input())));
  });
});

describe('narrative', () => {
  it('is empty without events and built only from event fields otherwise', () => {
    expect(buildReport(input()).narrative).toEqual([]);
    const events = [
      {
        kind: 'repair' as const,
        subject: 'IMG_9.ARW',
        decision: 'recopiat',
        reason: 'hash diferit',
        atUtc: '2026-11-05T14:20:00.000Z',
      },
      {
        kind: 'decision' as const,
        subject: 'Day cut',
        decision: 'cut at 04:00',
        reason: 'default rule',
        atUtc: '2026-11-05T14:04:00.000Z',
      },
    ];
    const r = buildReport(input({ events }));
    expect(r.narrative.map((p) => p.kind)).toEqual(['decision', 'repair']);
    expect(r.narrative[0]?.text).toContain('Day cut: cut at 04:00');
    expect(r.narrative[0]?.text).toContain('default rule');
    // every word-ish token in the narrative traces back to an event field or fixed template words
    const allowed = new Set([
      ...events.flatMap((e) =>
        [e.subject, e.decision, e.reason, e.atUtc].join(' ').split(/[^\p{L}\p{N}.-]+/u),
      ),
      'Decision',
      'Repair',
      'Reason',
      '',
    ]);
    for (const p of r.narrative) {
      for (const tok of p.text.split(/[^\p{L}\p{N}.-]+/u))
        expect(allowed.has(tok.replace(/\.$/, ''))).toBe(true);
    }
  });
});

describe('renderHtml', () => {
  it('contains every section, escapes content, and has no external assets', () => {
    const r = buildReport(
      input({
        events: [
          {
            kind: 'problem',
            subject: '<b>x</b>',
            decision: 'd',
            reason: 'r',
            atUtc: '2026-11-05T14:10:00.000Z',
          },
        ],
      }),
    );
    const html = renderHtml(r);
    for (const h of [
      'Sources',
      'Destinations',
      'Summary',
      'Card accounting',
      'Time corrections',
      'Integrity',
      'Timings',
      'Narrative',
    ]) {
      expect(html).toContain(`<h2>${h}`);
    }
    for (const needle of [
      'A001',
      'SN123',
      'Sony MRW-G2',
      'SSD-Shuttle',
      'exFAT',
      'xxh128',
      '0001_A001_2026-11-05_140309Z.mhl',
      'post-copy',
      'cold',
      'A7S3-1',
      '-02:00:00',
      'proxy SUB',
      '200.0 MB/s',
    ]) {
      expect(html).toContain(needle);
    }
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toMatch(/<script|src=|href=|@import|url\(/i);
  });

  it('shows red status prominently when accounting fails', () => {
    const base = input();
    const html = renderHtml(buildReport({ ...base, files: base.files.slice(1) }));
    expect(html).toContain('class="status red"');
    expect(html).toContain('RED');
    expect(html).toContain('THE SUM DOES NOT CLOSE');
  });

  it('includes Claude narrative once attached', () => {
    const html = renderHtml({ ...buildReport(input()), claudeNarrative: 'All went well.' });
    expect(html).toContain("Claude's narrative");
    expect(html).toContain('All went well.');
  });
});

describe('renderPdf', () => {
  it('renders a non-empty PDF with an embedded font covering diacritics', async () => {
    const buf = await renderPdf(buildReport(input()));
    expect(buf.length).toBeGreaterThan(5000);
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.toString('latin1')).toMatch(/\/FontFile2/);
  });
});

describe('store', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'dit-reports-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const guard = (log: string[]): WriteGuard => ({
    assertWritable(p) {
      log.push(p);
    },
  });

  it('writes json/html/pdf atomically via the guard with the specified names', async () => {
    const log: string[] = [];
    const out = await writeReport(root, buildReport(input()), guard(log));
    const dir = reportsDir(root);
    expect(nodePath.basename(out.json)).toBe('2026-11-05_140309Z_S-Bra-ov.json');
    expect((await fs.readdir(dir)).sort()).toEqual([
      '2026-11-05_140309Z_S-Bra-ov.html',
      '2026-11-05_140309Z_S-Bra-ov.json',
      '2026-11-05_140309Z_S-Bra-ov.pdf',
    ]);
    // no leftover temp files; every final and temp path was checked by the guard
    expect((await fs.readdir(dir)).some((n) => n.endsWith('.tmp'))).toBe(false);
    for (const f of [out.json, out.html, out.pdf]) expect(log).toContain(f);
    expect(log.filter((p) => p.endsWith('.tmp')).length).toBe(3);
    expect(
      (JSON.parse(await fs.readFile(out.json, 'utf8')) as SessionReport).session.sessionId,
    ).toBe('S-Brașov');
  });

  it('writes nothing when the guard refuses', async () => {
    const deny: WriteGuard = {
      assertWritable() {
        throw new Error('forbidden');
      },
    };
    await expect(writeReport(root, buildReport(input()), deny)).rejects.toThrow('forbidden');
    await expect(fs.readdir(reportsDir(root))).rejects.toThrow();
  });

  it('lists newest first and searches case/diacritic-insensitively', async () => {
    const g = guard([]);
    const a = buildReport(input());
    const b = buildReport(
      input({
        session: {
          ...input().session,
          sessionId: 'S2',
          projectName: 'Nunta',
          startedAtUtc: '2026-11-06T08:00:00.000Z',
          finishedAtUtc: '2026-11-06T09:00:00.000Z',
        },
        events: [
          {
            kind: 'decision',
            subject: 'camera',
            decision: 'time corrected',
            reason: 'wrong clock',
            atUtc: '2026-11-06T08:10:00.000Z',
          },
        ],
      }),
    );
    await writeReport(root, a, g);
    await writeReport(root, b, g);
    expect((await listReports(root)).map((l) => l.report.session.sessionId)).toEqual([
      'S2',
      'S-Brașov',
    ]);
    expect(
      (await searchHistory(root, 'tantar RESUSITA')).map((l) => l.report.session.sessionId),
    ).toEqual([]);
    expect(
      (await searchHistory(root, 'tantar reusita')).map((l) => l.report.session.sessionId),
    ).toEqual(['S-Brașov']);
    expect(
      (await searchHistory(root, 'wrong clock')).map((l) => l.report.session.sessionId),
    ).toEqual(['S2']);
    expect(await searchHistory(root, 'SN123 nunta')).toHaveLength(1);
    expect(await searchHistory(root, '')).toHaveLength(2);
    expect(await listReports(nodePath.join(root, 'none'))).toEqual([]);
  });

  it('attachNarrative rewrites all three files with the text', async () => {
    const g = guard([]);
    await writeReport(root, buildReport(input()), g);
    const out = await attachNarrative(reportsDir(root), 'S-Brașov', 'Summary from Claude.', g);
    expect((JSON.parse(await fs.readFile(out.json, 'utf8')) as SessionReport).claudeNarrative).toBe(
      'Summary from Claude.',
    );
    expect(await fs.readFile(out.html, 'utf8')).toContain('Summary from Claude.');
    await expect(attachNarrative(reportsDir(root), 'nope', 'x', g)).rejects.toSatisfy((e) =>
      isDitError(e, 'NOT_FOUND'),
    );
  });
});
