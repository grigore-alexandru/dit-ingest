import { DitError } from '../../errors/index.js';
import {
  createRefCountedHold,
  debounce,
  VOLUME_EVENT_DEBOUNCE_MS,
  VOLUME_POLL_INTERVAL_MS,
} from '../common.js';
import {
  CommandError,
  runCommand,
  spawnHelper,
  type CommandRunner,
  type HelperSpawner,
} from '../exec.js';
import type { MachineKind, PlatformProvider, WatchHandle } from '../types.js';
import {
  buildWinVolumes,
  parseWinEjectResult,
  parseWinInventory,
  winMachineKind,
} from './inventory.js';
import {
  ejectScript,
  INVENTORY_SCRIPT,
  MACHINE_KIND_SCRIPT,
  powershellArgs,
  SLEEP_HOLDER_SCRIPT,
  watchScript,
} from './scripts.js';

export interface Win32Deps {
  run: CommandRunner;
  spawn: HelperSpawner;
  pollIntervalMs: number;
  now: () => number;
}

export const defaultWin32Deps: Win32Deps = {
  run: runCommand,
  spawn: spawnHelper,
  pollIntervalMs: VOLUME_POLL_INTERVAL_MS,
  now: Date.now,
};

const POWERSHELL = 'powershell.exe';

/** Last non-empty line of a script's stdout (PowerShell may emit leading blank lines). */
function lastLine(stdout: string): string {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines[lines.length - 1] ?? '';
}

/**
 * Watches the volume set through one long-lived PowerShell agent printing a signature line per
 * interval; a changed line, or a gap > 2× the interval (sleep/wake), triggers `onChange`.
 * The agent is restarted if it dies.
 */
export function createWin32Watcher(deps: Win32Deps, onChange: () => void): WatchHandle {
  let closed = false;
  let prev: string | null = null;
  let lastAt = deps.now();
  let agent: ReturnType<HelperSpawner> | null = null;
  let restart: NodeJS.Timeout | null = null;
  const start = (): void => {
    agent = deps.spawn(POWERSHELL, powershellArgs(watchScript(deps.pollIntervalMs)));
    agent.onLine((line) => {
      if (closed) return;
      const t = deps.now();
      const slept = t - lastAt > 2 * deps.pollIntervalMs + 2_000;
      lastAt = t;
      if ((prev !== null && line !== prev) || slept) onChange();
      prev = line;
    });
    agent.onExit(() => {
      if (closed) return;
      restart = setTimeout(start, deps.pollIntervalMs);
      restart.unref();
    });
  };
  start();
  return {
    close() {
      closed = true;
      if (restart !== null) clearTimeout(restart);
      agent?.kill();
    },
  };
}

export function createWin32Provider(deps: Win32Deps = defaultWin32Deps): PlatformProvider {
  let machine: Promise<MachineKind> | null = null;
  const ps = async (script: string, timeoutMs = 60_000): Promise<string> =>
    lastLine((await deps.run(POWERSHELL, powershellArgs(script), { timeoutMs })).stdout);

  const machineKind = (): Promise<MachineKind> => {
    machine ??= ps(MACHINE_KIND_SCRIPT).then(winMachineKind, () => 'desktop' as const);
    return machine;
  };

  return {
    async listVolumes() {
      const [inventory, kind] = await Promise.all([ps(INVENTORY_SCRIPT), machineKind()]);
      return buildWinVolumes(parseWinInventory(inventory), kind);
    },
    watchVolumes(onChange) {
      const fire = debounce(onChange, VOLUME_EVENT_DEBOUNCE_MS);
      const w = createWin32Watcher(deps, fire);
      return {
        close() {
          w.close();
          fire.cancel();
        },
      };
    },
    async eject(volume) {
      if (volume.kind === 'internal-laptop' || volume.kind === 'internal-desktop') {
        throw new DitError('INVALID_INPUT', 'Refusing to eject an internal disk', {
          volumeKey: volume.volumeKey,
        });
      }
      if (volume.isNetwork || !volume.volumeKey.startsWith('\\\\?\\Volume{')) {
        throw new DitError(
          'INVALID_INPUT',
          'Only local volumes can be ejected; disconnect network drives in Explorer',
          {
            volumeKey: volume.volumeKey,
          },
        );
      }
      let out: string;
      try {
        out = await ps(ejectScript(volume.volumeKey), 120_000);
      } catch (e) {
        if (e instanceof CommandError) {
          throw new DitError(
            'INTERNAL',
            'The eject helper failed',
            { volumeKey: volume.volumeKey, stderr: e.stderr.trim() },
            { cause: e },
          );
        }
        throw e;
      }
      parseWinEjectResult(out, volume);
    },
    preventSleep: createRefCountedHold(() => {
      const holder = deps.spawn(POWERSHELL, powershellArgs(SLEEP_HOLDER_SCRIPT), { stdin: true });
      return () => {
        holder.writeLine('release');
        setTimeout(() => {
          holder.kill();
        }, 2_000).unref();
      };
    }),
    machineKind,
  };
}
