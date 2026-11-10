import { execFile } from 'node:child_process';
import type { Logger } from '../log/index.js';

export type NotificationKind = 'finished' | 'error' | 'safe-to-format' | 'single-copy';

export interface NotificationInput {
  title: string;
  body: string;
  kind: NotificationKind;
}

/** Contract: `notify` never throws and never rejects; failures are logged. */
export interface Notifier {
  notify(n: NotificationInput): Promise<void>;
}

export type ExecFn = (file: string, args: string[]) => Promise<void>;
export type WindowsToastFn = (n: NotificationInput) => Promise<void>;

export interface NotifierDeps {
  logger: Logger;
  platform?: NodeJS.Platform;
  exec?: ExecFn;
  windowsToast?: WindowsToastFn;
}

const defaultExec: ExecFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000 }, (err) => {
      if (err) reject(new Error(err.message, { cause: err }));
      else resolve();
    });
  });

/** SnoreToast through node-notifier, loaded lazily so a missing/incompatible package only disables toasts. */
const defaultWindowsToast: WindowsToastFn = async (n) => {
  const specifier = 'node-notifier';
  const mod = (await import(specifier)) as {
    default: { notify(o: Record<string, unknown>, cb: (e: Error | null) => void): void };
  };
  await new Promise<void>((resolve, reject) => {
    mod.default.notify({ title: n.title, message: n.body, sound: true, appID: 'DIT Ingest' }, (e) => {
      if (e) reject(e);
      else resolve();
    });
  });
};

function appleScriptString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
}

export function soundFor(kind: NotificationKind): string {
  return kind === 'error' ? 'Basso' : 'Glass';
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;
  const toast = deps.windowsToast ?? defaultWindowsToast;

  return {
    async notify(n) {
      try {
        if (platform === 'darwin') {
          const script = `display notification ${appleScriptString(n.body)} with title ${appleScriptString(n.title)}`;
          // Independent attempts: a failed banner must not silence the sound, and vice versa.
          const results = await Promise.allSettled([
            exec('osascript', ['-e', script]),
            exec('afplay', [`/System/Library/Sounds/${soundFor(n.kind)}.aiff`]),
          ]);
          for (const r of results) {
            if (r.status === 'rejected') deps.logger.warn({ kind: n.kind, err: String(r.reason) }, 'notification step failed');
          }
        } else if (platform === 'win32') {
          await toast(n);
        } else {
          deps.logger.info({ kind: n.kind, platform }, 'notifications not supported on this platform');
        }
      } catch (err) {
        deps.logger.warn({ kind: n.kind, err: String(err) }, 'notification failed');
      }
    },
  };
}

/** Test double: records calls. */
export class RecordingNotifier implements Notifier {
  readonly sent: NotificationInput[] = [];
  notify(n: NotificationInput): Promise<void> {
    this.sent.push(n);
    return Promise.resolve();
  }
}
