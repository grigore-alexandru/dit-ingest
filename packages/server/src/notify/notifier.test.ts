import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../log/index.js';
import { createNotifier, RecordingNotifier, windowsToastScript } from './index.js';

function logger(): Logger & { warns: unknown[] } {
  const warns: unknown[] = [];
  const l: Logger & { warns: unknown[] } = {
    warns,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (o) => void warns.push(o),
    error: vi.fn(),
    child: () => l,
  };
  return l;
}

describe('createNotifier', () => {
  it('macOS: osascript banner with escaped text plus afplay Glass', async () => {
    const calls: [string, string[]][] = [];
    const n = createNotifier({
      logger: logger(),
      platform: 'darwin',
      exec: (f, a) => (calls.push([f, a]), Promise.resolve()),
    });
    await n.notify({ title: 'Gata "A001"', body: 'a\\b\nc', kind: 'finished' });
    expect(calls[0]).toEqual([
      'osascript',
      ['-e', 'display notification "a\\\\b c" with title "Gata \\"A001\\""'],
    ]);
    expect(calls[1]).toEqual(['afplay', ['/System/Library/Sounds/Glass.aiff']]);
  });

  it('error kind uses a different sound; a failing banner does not stop the sound and never throws', async () => {
    const calls: string[] = [];
    const log = logger();
    const n = createNotifier({
      logger: log,
      platform: 'darwin',
      exec: (f, a) => {
        calls.push(`${f} ${a.join(' ')}`);
        return f === 'osascript' ? Promise.reject(new Error('denied')) : Promise.resolve();
      },
    });
    await expect(n.notify({ title: 't', body: 'b', kind: 'error' })).resolves.toBeUndefined();
    expect(calls.some((c) => c.includes('Basso.aiff'))).toBe(true);
    expect(log.warns).toHaveLength(1);
  });

  it('Windows: runs powershell with an encoded script containing escaped title/body', async () => {
    const calls: [string, string[]][] = [];
    const n = createNotifier({
      logger: logger(),
      platform: 'win32',
      exec: (f, a) => (calls.push([f, a]), Promise.resolve()),
    });
    await n.notify({ title: 'Say "hi" $env:X', body: 'a`b <c> & d', kind: 'safe-to-format' });
    const [file, args] = calls[0] ?? ['', []];
    expect(file).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args[3] ?? '', 'base64').toString('utf16le');
    expect(script).toContain('Say `"hi`" `$env:X');
    expect(script).toContain('a``b &lt;c&gt; &amp; d');
    expect(script).not.toMatch(/[^`]\$env/);
    expect(script).toContain('ToastNotificationManager');
    expect(script).toContain('WindowsPowerShell\\v1.0\\powershell.exe');
    expect(script).toContain('[System.Media.SystemSounds]::Asterisk.Play()');
  });

  it('Windows: exec failure is logged, not thrown; error kind uses Hand sound', async () => {
    const log = logger();
    const n = createNotifier({
      logger: log,
      platform: 'win32',
      exec: () => Promise.reject(new Error('no powershell')),
    });
    await expect(n.notify({ title: 't', body: 'b', kind: 'error' })).resolves.toBeUndefined();
    expect(log.warns).toHaveLength(1);
    expect(windowsToastScript({ title: 't', body: 'b', kind: 'error' })).toContain(
      'SystemSounds]::Hand',
    );
  });

  it('other platforms are a logged no-op', async () => {
    const exec = vi.fn();
    const n = createNotifier({ logger: logger(), platform: 'linux', exec });
    await n.notify({ title: 't', body: 'b', kind: 'single-copy' });
    expect(exec).not.toHaveBeenCalled();
  });

  it('RecordingNotifier records', async () => {
    const r = new RecordingNotifier();
    await r.notify({ title: 'a', body: 'b', kind: 'finished' });
    expect(r.sent).toEqual([{ title: 'a', body: 'b', kind: 'finished' }]);
  });
});
