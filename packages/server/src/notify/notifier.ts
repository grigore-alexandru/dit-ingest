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

export interface NotifierDeps {
  logger: Logger;
  platform?: NodeJS.Platform;
  exec?: ExecFn;
}

const defaultExec: ExecFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000 }, (err) => {
      if (err) reject(new Error(err.message, { cause: err }));
      else resolve();
    });
  });

function appleScriptString(s: string): string {
  return `"${s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')}"`;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Escapes text for a PowerShell double-quoted string literal. */
function psDoubleQuoted(s: string): string {
  return `"${s
    .replace(/`/g, '``')
    .replace(/"/g, '`"')
    .replace(/\$/g, '`$')
    .replace(/[\r\n]+/g, ' ')}"`;
}

/** Toast via WinRT under the PowerShell AppId, plus a system sound. No npm dependency. */
export function windowsToastScript(n: NotificationInput): string {
  const sound = n.kind === 'error' ? 'Hand' : 'Asterisk';
  const xml = `<toast><visual><binding template='ToastGeneric'><text>${xmlEscape(n.title)}</text><text>${xmlEscape(n.body)}</text></binding></visual><audio silent='true'/></toast>`;
  return [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$xml.LoadXml(${psDoubleQuoted(xml)})`,
    '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${psDoubleQuoted(POWERSHELL_APP_ID)}).Show($toast)`,
    `[System.Media.SystemSounds]::${sound}.Play()`,
    'Start-Sleep -Milliseconds 800',
  ].join('\n');
}

const POWERSHELL_APP_ID =
  '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function soundFor(kind: NotificationKind): string {
  return kind === 'error' ? 'Basso' : 'Glass';
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;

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
            if (r.status === 'rejected')
              deps.logger.warn({ kind: n.kind, err: String(r.reason) }, 'notification step failed');
          }
        } else if (platform === 'win32') {
          await exec('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-EncodedCommand',
            encodePowerShell(windowsToastScript(n)),
          ]);
        } else {
          deps.logger.info(
            { kind: n.kind, platform },
            'notifications not supported on this platform',
          );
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
