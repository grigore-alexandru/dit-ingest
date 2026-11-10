import {
  CardsResponseSchema,
  DrivesResponseSchema,
  HistoryResponseSchema,
  JobSchema,
  MAX_PROGRESS_HZ,
  PlanSchema,
  ProjectsResponseSchema,
  ReportsResponseSchema,
  ServerEventSchema,
  SessionReportSchema,
  StatusResponseSchema,
  SyncProposalSchema,
  TemplatesResponseSchema,
  type ServerEvent,
} from '@dit/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiRequestError } from '../api/client.js';
import { MockEngine } from './server.js';

let engine: MockEngine;
afterEach(() => {
  engine.dispose();
});

const make = (warmupSec = 0) =>
  (engine = new MockEngine({ autoTick: false, latencyMs: 0, warmupSec }));

async function goproPlan(e: MockEngine) {
  const projectId = (await e.listProjects()).projects[0]?.settings.projectId ?? '';
  const dests = (await e.getDestinations()).destinations
    .filter((d) => d.connected)
    .map((d) => d.driveId ?? '');
  return e.buildPlan({ projectId, sources: ['disk5s1'], destinations: dests });
}

describe('mock engine conforms to the API contract', () => {
  it('every JSON response parses with its zod schema', async () => {
    const e = make(5);
    StatusResponseSchema.parse(await e.getStatus());
    ProjectsResponseSchema.parse(await e.listProjects());
    TemplatesResponseSchema.parse(await e.listTemplates());
    CardsResponseSchema.parse(await e.getRegistryCards());
    DrivesResponseSchema.parse(await e.getRegistryDrives());
    const reports = ReportsResponseSchema.parse(await e.listReports());
    HistoryResponseSchema.parse(await e.getHistory({ q: 'lisbon' }));
    for (const r of reports.reports) SessionReportSchema.parse(await e.getReport(r.sessionId));
    const projectId = (await e.listProjects()).projects[0]?.settings.projectId ?? '';
    SyncProposalSchema.parse(await e.proposeSync({ projectId }));
    PlanSchema.parse(await goproPlan(e));
    const status = await e.getStatus();
    const jobId = status.jobs[0]?.jobId ?? '';
    JobSchema.parse(await e.getJob(jobId));
  });

  it('streams contract-valid events: hello, full snapshot, then deltas at ≤ 10 Hz', async () => {
    const e = make(5);
    const events: ServerEvent[] = [];
    const dispose = e.connect({
      onEvent: (ev) => events.push(ServerEventSchema.parse(ev)),
      onState: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(events[0]?.type).toBe('hello');
    const first = events.find((ev) => ev.type === 'job.progress');
    expect(first?.type === 'job.progress' && first.snapshot.full).toBe(true);
    for (let i = 0; i < 10; i++) e.tick(1 / MAX_PROGRESS_HZ);
    const progress = events.filter(
      (ev): ev is Extract<ServerEvent, { type: 'job.progress' }> => ev.type === 'job.progress',
    );
    expect(progress.length).toBe(11); // 1 full + 10 deltas for 1 s of ticks
    const seqs = progress.map((p) => p.snapshot.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(progress.at(-1)?.snapshot.full).toBe(false);
    dispose();
  });

  it('per-destination folder counters add up to the destination totals', async () => {
    const e = make(30);
    const job = await e.getJob((await e.getStatus()).jobs[0]?.jobId ?? '');
    for (const d of job.progress.destinations) {
      expect(d.folders.reduce((s, f) => s + f.total, 0)).toBe(d.filesTotal);
      expect(d.folders.reduce((s, f) => s + f.done, 0)).toBe(d.filesDone);
    }
    expect(job.progress.totals.bytesDone).toBeGreaterThan(0);
  });
});

describe('mock plan flow', () => {
  it('inbox blocks approval until every file is decided; edits change the hash', async () => {
    const e = make();
    const plan = await goproPlan(e);
    expect(plan.inbox.length).toBe(2);
    expect(plan.approvable).toBe(false);
    await expect(e.approvePlan(plan.planId, { planHash: plan.planHash })).rejects.toMatchObject({
      code: 'PLAN_NOT_APPROVABLE',
    });

    const edited = await e.editPlan(plan.planId, {
      edits: [
        {
          op: 'assign-inbox',
          refs: { itemIds: plan.inbox.map((i) => i.itemId) },
          target: { kind: 'unsorted' },
        },
      ],
    });
    expect(edited.inbox).toEqual([]);
    expect(edited.approvable).toBe(true);
    expect(edited.planHash).not.toBe(plan.planHash);
    expect(edited.items.filter((i) => i.targetPath?.startsWith('Unsorted/'))).toHaveLength(2);

    await expect(e.approvePlan(plan.planId, { planHash: plan.planHash })).rejects.toBeInstanceOf(
      ApiRequestError,
    );
    const approved = await e.approvePlan(plan.planId, { planHash: edited.planHash });
    expect(approved.state).toBe('approved');
    await expect(
      e.editPlan(plan.planId, { edits: [{ op: 'set-camera-label', cameraKey: 'x', label: 'y' }] }),
    ).rejects.toMatchObject({ code: 'PLAN_NOT_APPROVABLE' });
  });

  it('a camera offset correction moves every file of that camera', async () => {
    const e = make();
    const plan = await goproPlan(e);
    const cam = plan.cameras[0];
    const before = plan.items.find((i) => i.captureLocal !== null);
    const edited = await e.editPlan(plan.planId, {
      edits: [{ op: 'set-camera-offset', cameraKey: cam?.cameraKey ?? '', offsetMinutes: 60 }],
    });
    const after = edited.items.find((i) => i.itemId === before?.itemId);
    expect(edited.cameras[0]?.clock).toMatchObject({ offsetMinutes: 60, source: 'user' });
    expect(Date.parse(`${after?.captureLocal ?? ''}Z`)).toBe(
      Date.parse(`${before?.captureLocal ?? ''}Z`) - 3600_000,
    );
  });

  it('accounting closes for every source', async () => {
    const e = make();
    const plan = await goproPlan(e);
    for (const a of plan.accounting) {
      expect(a.toCopy + a.alreadyPresent + a.duplicates + a.excluded + a.inbox).toBe(a.cardTotal);
      expect(a.balanced).toBe(true);
    }
  });

  it('an approved plan runs to completion and emits job.state + safe-to-format', async () => {
    const e = make();
    const plan = await goproPlan(e);
    const edited = await e.editPlan(plan.planId, {
      edits: [
        {
          op: 'assign-inbox',
          refs: { itemIds: plan.inbox.map((i) => i.itemId) },
          target: { kind: 'unsorted' },
        },
      ],
    });
    await e.approvePlan(plan.planId, { planHash: edited.planHash });
    const events: ServerEvent[] = [];
    e.connect({ onEvent: (ev) => events.push(ev), onState: () => undefined });
    const job = await e.createJob({ planId: plan.planId });
    for (let i = 0; i < 4000 && (await e.getJob(job.jobId)).state === 'running'; i++) e.tick(0.5);
    const final = await e.getJob(job.jobId);
    expect(final.state).toBe('completed');
    expect(final.progress.totals.filesVerified).toBe(final.progress.totals.files);
    expect(
      events.some(
        (ev) => ev.type === 'job.state' && ev.jobId === job.jobId && ev.state === 'completed',
      ),
    ).toBe(true);
    expect(
      events.some((ev) => ev.type === 'notification' && ev.notification.kind === 'safe-to-format'),
    ).toBe(true);
  });

  it('pause stops progress; disconnect makes HTTP fail and stops events', async () => {
    const e = make(5);
    const jobId = (await e.getStatus()).jobs[0]?.jobId ?? '';
    await e.jobAction(jobId, 'pause');
    const a = (await e.getJob(jobId)).progress.totals.bytesDone;
    e.tick(1);
    expect((await e.getJob(jobId)).progress.totals.bytesDone).toBe(a);
    const events: ServerEvent[] = [];
    const states: string[] = [];
    e.connect({ onEvent: (ev) => events.push(ev), onState: (s) => states.push(s) });
    e.simulateDisconnect();
    const n = events.length;
    e.tick(1);
    expect(events.length).toBe(n);
    expect(states.at(-1)).toBe('closed');
    await expect(e.getStatus()).rejects.toMatchObject({ code: 'ENGINE_UNREACHABLE' });
  });
});
