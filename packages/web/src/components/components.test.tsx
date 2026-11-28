// @vitest-environment jsdom
import type { ApiPlan } from '@dit/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RateWindow } from '../lib/eta.js';
import { statusBarModel } from '../lib/progress.js';
import { MockEngine } from '../mock/server.js';
import { ApproveBar } from './ApproveBar.js';
import { SingleCopyBanner, DisconnectedBanner } from './Banners.js';
import { lineRate, Schematic } from './Schematic.js';
import { StatusBar } from './StatusBar.js';

afterEach(cleanup);

let plan: ApiPlan;
beforeAll(async () => {
  const engine = new MockEngine({ autoTick: false, latencyMs: 0, warmupSec: 0 });
  plan = await engine.buildPlan({
    projectId: (await engine.listProjects()).projects[0]?.settings.projectId ?? '',
    sources: ['disk5s1'],
    destinations: [(await engine.getDestinations()).destinations[0]?.driveId ?? ''],
  });
  engine.dispose();
});

describe('ApproveBar', () => {
  it('disables approval while the inbox is not empty and lists the blocker', () => {
    expect(plan.inbox.length).toBeGreaterThan(0);
    const onApprove = vi.fn();
    render(<ApproveBar plan={plan} busy={false} onApprove={onApprove} onStart={vi.fn()} />);
    const button = screen.getByRole('button', { name: /approve plan/i });
    expect(button).toHaveProperty('disabled', true);
    expect(screen.getByText(/in the Inbox need a decision/)).toBeTruthy();
    fireEvent.click(button);
    expect(onApprove).not.toHaveBeenCalled();
  });

  it('stays disabled when the server says approvable but the inbox still has files', () => {
    render(
      <ApproveBar
        plan={{ ...plan, approvable: true, blockers: [] }}
        busy={false}
        onApprove={vi.fn()}
        onStart={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /approve plan/i })).toHaveProperty('disabled', true);
  });

  it('enables approval with an empty inbox and shows the plan hash', () => {
    const ready: ApiPlan = { ...plan, inbox: [], blockers: [], approvable: true };
    const onApprove = vi.fn();
    render(<ApproveBar plan={ready} busy={false} onApprove={onApprove} onStart={vi.fn()} />);
    const button = screen.getByRole('button', { name: /approve plan/i });
    expect(button).toHaveProperty('disabled', false);
    expect(button.textContent).toContain(plan.planHash.slice(0, 8));
    expect(screen.getByTestId('plan-hash').getAttribute('title')).toBe(plan.planHash);
    fireEvent.click(button);
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it('speaks of the "plan", not of internal type names', () => {
    render(
      <ApproveBar
        plan={{ ...plan, inbox: [], state: 'expired', expiredReason: 'card changed' }}
        busy={false}
        onApprove={vi.fn()}
        onStart={vi.fn()}
      />,
    );
    expect(screen.getByTestId('approve-bar').textContent).toContain('Plan expired');
    expect(screen.getByTestId('approve-bar').textContent).not.toContain('ApiPlan');
  });

  it('offers Start copy once approved', () => {
    const onStart = vi.fn();
    render(
      <ApproveBar
        plan={{ ...plan, inbox: [], state: 'approved' }}
        busy={false}
        onApprove={vi.fn()}
        onStart={onStart}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start copy' }));
    expect(onStart).toHaveBeenCalledOnce();
  });
});

describe('StatusBar', () => {
  const snapshot = {
    jobId: 'j' as never,
    seq: 3,
    at: '2026-11-09T10:00:00.000Z' as never,
    state: 'running' as const,
    totals: { files: 172, filesVerified: 54, filesFailed: 0, bytes: 39e9, bytesDone: 7.1e9 },
    bytesPerSec: 269.8e6,
    sources: [],
    destinations: [],
    full: true,
    files: [],
  };

  it('renders files, GB, MB/s, moving-average ETA and percent', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(10_000, 2.5e9); // 250 MB/s average
    render(<StatusBar model={statusBarModel(snapshot, w, true)} state="running" />);
    expect(screen.getByTestId('sb-files').textContent).toBe('54 / 172');
    expect(screen.getByTestId('sb-bytes').textContent).toBe('7.1 GB / 39.0 GB');
    expect(screen.getByTestId('sb-rate').textContent).toBe('269.8 MB/s');
    expect(screen.getByTestId('sb-avg').textContent).toBe('250.0 MB/s');
    expect(screen.getByTestId('sb-eta').textContent).toBe('2:08'); // 31.9 GB / 250 MB/s = 127.6 s
    expect(screen.getByTestId('sb-pct').textContent).toBe('18.2%');
  });

  it('shows dashes instead of rates when disconnected', () => {
    const w = new RateWindow();
    w.push(0, 0);
    w.push(10_000, 2.5e9);
    render(<StatusBar model={statusBarModel(snapshot, w, false)} state="running" />);
    expect(screen.getByTestId('sb-rate').textContent).toBe('—');
    expect(screen.getByTestId('sb-eta').textContent).toBe('—');
    expect(screen.getByTestId('sb-bytes').textContent).toBe('7.1 GB / 39.0 GB');
  });
});

describe('Schematic', () => {
  const src = {
    volumeKey: 'disk4s1',
    label: 'CARD-07',
    bytesPerSec: 120e6,
    bytesRead: 1,
    bytesTotal: 2,
  };
  const dst = {
    driveId: 'd1' as never,
    name: 'T7',
    state: 'active' as const,
    bytesPerSec: 120e6,
    bytesDone: 5,
    bytesTotal: 10,
    filesDone: 7,
    filesTotal: 20,
    folders: [
      { path: 'Photos/Day 01 - 04.11.2026', done: 7, total: 12, bytesDone: 0, bytesTotal: 0 },
      { path: 'Videos/Day 01 - 04.11.2026', done: 0, total: 8, bytesDone: 0, bytesTotal: 0 },
    ],
  };

  it('draws per-folder "X of Y" counters with intermediate totals', () => {
    render(
      <Schematic
        live
        snapshot={null}
        sources={[
          {
            volumeKey: 'disk4s1',
            title: 'CARD-07',
            subtitle: 'Sony A6400',
            kind: 'sd-card',
            progress: src,
          },
        ]}
        destinations={[{ key: 'd1', title: 'T7', subtitle: 'exFAT', kind: 'ssd', progress: dst }]}
      />,
    );
    expect(screen.getByTestId('folder-Photos').textContent).toContain('7 of 12');
    expect(screen.getByTestId('folder-Photos/Day 01 - 04.11.2026').textContent).toContain(
      '7 of 12',
    );
    expect(screen.getByTestId('folder-Videos').textContent).toContain('0 of 8');
    expect(screen.getByTestId('dst-d1').textContent).toContain('7 of 20 files');
    expect(screen.getByTestId('dst-d1').textContent).toContain('120.0 MB/s');
  });

  it('shows no rates when not live', () => {
    render(
      <Schematic
        live={false}
        snapshot={null}
        sources={[
          { volumeKey: 'disk4s1', title: 'CARD-07', subtitle: '', kind: 'sd-card', progress: src },
        ]}
        destinations={[{ key: 'd1', title: 'T7', subtitle: '', kind: 'ssd', progress: dst }]}
      />,
    );
    expect(screen.getByTestId('dst-d1').textContent).not.toContain('MB/s');
  });

  it('splits a destination rate across sources by their read share', () => {
    const a = { ...src, volumeKey: 'a', bytesPerSec: 300 };
    const b = { ...src, volumeKey: 'b', bytesPerSec: 100 };
    const d = { ...dst, bytesPerSec: 200 };
    expect(lineRate(a, d, [a, b])).toBe(150);
    expect(lineRate(b, d, [a, b])).toBe(50);
    expect(lineRate({ ...a, bytesPerSec: 0 }, d, [{ ...a, bytesPerSec: 0 }])).toBe(0);
    expect(lineRate(null, d, [])).toBe(0);
  });
});

describe('banners', () => {
  it('single-copy banner shows the count and hides at zero', () => {
    const { rerender } = render(<SingleCopyBanner files={37} bytes={6.7e9} />);
    expect(screen.getByTestId('single-copy-banner').textContent).toContain(
      '37 files exist in a single copy',
    );
    rerender(<SingleCopyBanner files={0} bytes={0} />);
    expect(screen.queryByTestId('single-copy-banner')).toBeNull();
  });

  it('engine-disconnected banner appears unless the connection is open', () => {
    const { rerender } = render(<DisconnectedBanner connection="closed" />);
    expect(screen.getByTestId('engine-disconnected').textContent).toContain('Engine disconnected');
    rerender(<DisconnectedBanner connection="open" />);
    expect(screen.queryByTestId('engine-disconnected')).toBeNull();
  });
});
