import fs from 'node:fs';
import type { VolumeInfo } from '@dit/shared';
import { DitError, isDitError } from '../../errors/index.js';
import {
  createPollingWatcher,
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
import type { MachineKind, PlatformProvider } from '../types.js';
import {
  buildMacNetworkVolumeInfo,
  buildMacVolumeInfo,
  macMachineKind,
  physicalStoreIds,
} from './classify.js';
import {
  isUserVisibleMount,
  listedVolumes,
  listSignature,
  networkMounts,
  parseDiskutilInfo,
  parseDiskutilList,
  parseHdiutilImages,
  parseMountOutput,
  type MacDiskInfo,
} from './diskutil-parse.js';

export interface DarwinDeps {
  run: CommandRunner;
  spawn: HelperSpawner;
  /** bavail × bsize and blocks × bsize of a mount point; null when unavailable. */
  statfs(path: string): Promise<{ freeBytes: number; capacityBytes: number } | null>;
  /** `st_dev` of a path; null when unavailable. */
  statDev(path: string): Promise<number | null>;
  /** Watches a directory's entries; returns null when it cannot. */
  watchDir(dir: string, onEvent: () => void): { close(): void } | null;
  pollIntervalMs: number;
  pid: number;
}

export const defaultDarwinDeps: DarwinDeps = {
  run: runCommand,
  spawn: spawnHelper,
  async statfs(p) {
    try {
      const s = await fs.promises.statfs(p);
      return { freeBytes: s.bavail * s.bsize, capacityBytes: s.blocks * s.bsize };
    } catch {
      return null;
    }
  },
  async statDev(p) {
    try {
      return (await fs.promises.stat(p)).dev;
    } catch {
      return null;
    }
  },
  watchDir(dir, onEvent) {
    try {
      const w = fs.watch(dir, { persistent: false }, () => {
        onEvent();
      });
      w.on('error', () => undefined);
      return w;
    } catch {
      return null;
    }
  },
  pollIntervalMs: VOLUME_POLL_INTERVAL_MS,
  pid: process.pid,
};

interface ResolvedVolume {
  volume: MacDiskInfo;
  physical: MacDiskInfo;
  physicalIds: string[];
}

/** Matches diskutil's refusal message: "Unmount of diskN failed: ... dissented by PID 123 (/path/proc)". */
export function ejectFailureError(output: string, volume: VolumeInfo): DitError {
  const m = /dissented by PID (\d+)(?: \(([^)]*)\))?/i.exec(output);
  if (m !== null || /busy|could not be unmounted|in use/i.test(output)) {
    return new DitError(
      'LOCKED',
      `Eject of ${volume.label ?? volume.mountPath} was refused: the volume is in use`,
      {
        volumeKey: volume.volumeKey,
        pid: m?.[1] !== undefined ? Number(m[1]) : null,
        process: m?.[2] ?? null,
        output: output.trim(),
      },
    );
  }
  return new DitError('INTERNAL', `Eject of ${volume.label ?? volume.mountPath} failed`, {
    volumeKey: volume.volumeKey,
    output: output.trim(),
  });
}

export function createDarwinProvider(deps: DarwinDeps = defaultDarwinDeps): PlatformProvider {
  let machine: Promise<MachineKind> | null = null;

  const diskutilInfo = async (id: string): Promise<MacDiskInfo> =>
    parseDiskutilInfo((await deps.run('diskutil', ['info', '-plist', id])).stdout);

  const machineKind = (): Promise<MachineKind> => {
    machine ??= (async () => {
      const model = await deps.run('sysctl', ['-n', 'hw.model']).then(
        (r) => r.stdout,
        () => '',
      );
      const batt = await deps.run('pmset', ['-g', 'batt']).then(
        (r) => r.stdout,
        () => '',
      );
      return macMachineKind(model, batt);
    })();
    return machine;
  };

  async function networkVolumes(): Promise<VolumeInfo[]> {
    let text: string;
    try {
      text = (await deps.run('/sbin/mount', [])).stdout;
    } catch {
      return [];
    }
    return Promise.all(
      networkMounts(parseMountOutput(text)).map(async (m) =>
        buildMacNetworkVolumeInfo(m, await deps.statfs(m.mountPoint)),
      ),
    );
  }

  async function listVolumes(): Promise<VolumeInfo[]> {
    const list = parseDiskutilList((await deps.run('diskutil', ['list', '-plist'])).stdout);
    const wanted = listedVolumes(list).filter((v) =>
      isUserVisibleMount(v.mountPoint, v.osInternal),
    );
    const kind = await machineKind();
    const cache = new Map<string, Promise<MacDiskInfo>>();
    const info = (id: string): Promise<MacDiskInfo> => {
      let p = cache.get(id);
      if (p === undefined) {
        p = diskutilInfo(id);
        cache.set(id, p);
      }
      return p;
    };

    const resolved = await Promise.all(
      wanted.map(async (v): Promise<ResolvedVolume | null> => {
        try {
          const volume = await info(v.deviceIdentifier);
          if (volume.MountPoint === undefined || volume.MountPoint === '') return null; // unmounted meanwhile
          const parent = await info(volume.ParentWholeDisk);
          const storeWholes = await Promise.all(
            physicalStoreIds(volume, parent).map(async (s) => (await info(s)).ParentWholeDisk),
          );
          const physicalIds = [...new Set(storeWholes)].sort();
          const physical = await info(physicalIds[0] ?? parent.DeviceIdentifier);
          return { volume, physical, physicalIds };
        } catch (e) {
          // A disk that vanished between `list` and `info` is simply not listed this round.
          if (e instanceof CommandError) return null;
          throw e;
        }
      }),
    );
    const vols = resolved.filter((r): r is ResolvedVolume => r !== null);

    // Disk images count as the physical disk that holds their image file (research §5.1).
    const hostKey = new Map<string, string | null>();
    if (vols.some((r) => r.physical.BusProtocol === 'Disk Image')) {
      const images = await deps.run('hdiutil', ['info', '-plist']).then(
        (r) => parseHdiutilImages(r.stdout),
        () => new Map<string, string>(),
      );
      const devToKey = new Map<number, string>();
      for (const r of vols) {
        if (r.physical.BusProtocol === 'Disk Image' || r.volume.MountPoint === undefined) continue;
        const dev = await deps.statDev(r.volume.MountPoint);
        if (dev !== null) devToKey.set(dev, `darwin:${r.physicalIds.join('+')}`);
      }
      for (const r of vols) {
        if (r.physical.BusProtocol !== 'Disk Image') continue;
        const imagePath = images.get(r.physical.DeviceIdentifier);
        const dev = imagePath === undefined ? null : await deps.statDev(imagePath);
        hostKey.set(r.physical.DeviceIdentifier, dev === null ? null : (devToKey.get(dev) ?? null));
      }
    }

    const out = await Promise.all(
      vols.map(async (r) =>
        buildMacVolumeInfo({
          volume: r.volume,
          physical: r.physical,
          physicalDiskKey:
            r.physical.BusProtocol === 'Disk Image'
              ? (hostKey.get(r.physical.DeviceIdentifier) ?? null)
              : `darwin:${r.physicalIds.join('+')}`,
          statfsFreeBytes: (await deps.statfs(r.volume.MountPoint ?? ''))?.freeBytes ?? null,
          machine: kind,
        }),
      ),
    );
    out.push(...(await networkVolumes()));
    return out.sort((a, b) => (a.mountPath < b.mountPath ? -1 : a.mountPath > b.mountPath ? 1 : 0));
  }

  async function signature(): Promise<string> {
    const list = parseDiskutilList((await deps.run('diskutil', ['list', '-plist'])).stdout);
    const net = await deps.run('/sbin/mount', []).then(
      (r) => networkMounts(parseMountOutput(r.stdout)).map((m) => m.mountPoint),
      () => [] as string[],
    );
    return `${listSignature(list)}\n#net\n${net.sort().join('\n')}`;
  }

  return {
    listVolumes,
    watchVolumes(onChange) {
      const fire = debounce(onChange, VOLUME_EVENT_DEBOUNCE_MS);
      const watcher = deps.watchDir('/Volumes', fire);
      const poll = createPollingWatcher({
        intervalMs: deps.pollIntervalMs,
        signature,
        onChange: fire,
      });
      return {
        close() {
          watcher?.close();
          poll.close();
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
      try {
        if (volume.isNetwork) {
          await deps.run('diskutil', ['unmount', volume.mountPath]);
          return;
        }
        // Device ids are reused after reconnects: make sure the id still names this very volume.
        const current = await diskutilInfo(volume.volumeKey).catch(() => null);
        const sameUuid = (current?.VolumeUUID?.toUpperCase() ?? null) === volume.volumeUuid;
        if (current?.MountPoint !== volume.mountPath || !sameUuid) {
          throw new DitError(
            'NOT_FOUND',
            'The volume is no longer mounted (or its device id changed)',
            {
              volumeKey: volume.volumeKey,
              mountPath: volume.mountPath,
            },
          );
        }
        await deps.run('diskutil', ['eject', volume.volumeKey], { timeoutMs: 60_000 });
      } catch (e) {
        if (isDitError(e)) throw e;
        if (e instanceof CommandError) throw ejectFailureError(`${e.stdout}\n${e.stderr}`, volume);
        throw e;
      }
    },
    // -i: no idle system sleep; -m: no disk idle sleep (HDD destinations); -w: auto-release if we die.
    preventSleep: createRefCountedHold(() => {
      const p = deps.spawn('caffeinate', ['-i', '-m', '-w', String(deps.pid)]);
      return () => {
        p.kill();
      };
    }),
    machineKind,
  };
}
