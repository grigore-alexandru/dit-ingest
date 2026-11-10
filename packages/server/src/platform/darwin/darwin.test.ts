import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VolumeInfo } from '@dit/shared';
import { describe, expect, it, vi } from 'vitest';
import { isDitError } from '../../errors/index.js';
import { CommandError, type CommandRunner, type HelperProcess } from '../exec.js';
import { buildMacVolumeInfo, classifyMacDisk, macMachineKind } from './classify.js';
import {
  isUserVisibleMount,
  listedVolumes,
  listSignature,
  networkMounts,
  networkShareKey,
  parseDiskutilInfo,
  parseDiskutilList,
  parseHdiutilImages,
  parseMountOutput,
} from './diskutil-parse.js';
import { createDarwinProvider, ejectFailureError, type DarwinDeps } from './provider.js';

const FIX = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string): string => fs.readFileSync(nodePath.join(FIX, name), 'utf8');
const info = (name: string) => parseDiskutilInfo(fixture(name));

const INFO_BY_ID: Record<string, string> = {
  disk0: 'info-disk0-internal-whole-real.plist',
  disk0s2: 'info-disk0s2-apfs-store-real.plist',
  disk3: 'info-disk3-apfs-container-real.plist',
  disk3s5: 'info-disk3s5-data-real.plist',
  disk4: 'info-disk4-usb-ssd-whole-real.plist',
  disk4s1: 'info-disk4s1-usb-ssd-exfat-real.plist',
  disk5: 'synthetic-image-whole.plist',
  disk5s1: 'synthetic-image-exfat-volume.plist',
};

const MOUNT_TEXT = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)
map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)
/dev/disk4s1 on /Volumes/T7 Shield (exfat, local, nodev, nosuid, noowners, noatime, fskit)
//alex:secret@nas01._smb._tcp.local/footage on /Volumes/footage (smbfs, nodev, nosuid, mounted by alex)
garbage line`;

interface FakeOpts {
  listFile?: string;
  missing?: string[];
}

function fakeDeps(opts: FakeOpts = {}): {
  deps: DarwinDeps;
  calls: string[][];
  spawned: string[][];
  kills: number[];
} {
  const calls: string[][] = [];
  const spawned: string[][] = [];
  const kills: number[] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    const ok = (stdout: string) => Promise.resolve({ stdout, stderr: '' });
    if (cmd === 'diskutil' && args[0] === 'list')
      return ok(fixture(opts.listFile ?? 'list-real.plist'));
    if (cmd === 'diskutil' && args[0] === 'info') {
      const id = args[2] ?? '';
      const file = INFO_BY_ID[id];
      if (file === undefined || opts.missing?.includes(id)) {
        return Promise.reject(
          new CommandError('not found', cmd, 1, '', `Could not find disk: ${id}`),
        );
      }
      return ok(fixture(file));
    }
    if (cmd === 'hdiutil') return ok(fixture('synthetic-hdiutil-info.plist'));
    if (cmd === '/sbin/mount') return ok(MOUNT_TEXT);
    if (cmd === 'sysctl') return ok('Mac15,12\n');
    if (cmd === 'pmset') return ok(' -InternalBattery-0 (id=1)\t100%; charged; present: true\n');
    if (cmd === 'diskutil' && (args[0] === 'eject' || args[0] === 'unmount')) return ok('');
    return Promise.reject(new Error(`unexpected command ${cmd}`));
  };
  const deps: DarwinDeps = {
    run,
    spawn: (cmd, args) => {
      spawned.push([cmd, ...args]);
      const p: HelperProcess = {
        pid: 4242,
        writeLine: () => undefined,
        onLine: () => undefined,
        onExit: () => undefined,
        kill: () => kills.push(1),
      };
      return p;
    },
    statfs: (p) =>
      Promise.resolve(
        p === '/Volumes/footage'
          ? { freeBytes: 5, capacityBytes: 10 }
          : { freeBytes: 1000, capacityBytes: 2000 },
      ),
    statDev: (p) =>
      Promise.resolve(
        p === '/System/Volumes/Data' || p.startsWith('/private/tmp/') ? 16777233 : 99,
      ),
    watchDir: () => null,
    pollIntervalMs: 4000,
    pid: 777,
  };
  return { deps, calls, spawned, kills };
}

describe('diskutil plist parsers (real fixtures from this Mac)', () => {
  it('parses diskutil list and finds the mounted, user-visible volumes', () => {
    const list = parseDiskutilList(fixture('list-real.plist'));
    expect(list.WholeDisks).toContain('disk0');
    const visible = listedVolumes(list).filter((v) =>
      isUserVisibleMount(v.mountPoint, v.osInternal),
    );
    expect(visible.map((v) => v.deviceIdentifier).sort()).toEqual(['disk3s5', 'disk4s1']);
    expect(visible.find((v) => v.deviceIdentifier === 'disk4s1')?.mountPoint).toBe(
      '/Volumes/T7 Shield',
    );
  });

  it('hides system mounts but keeps /Volumes, the Data volume and images mounted elsewhere', () => {
    expect(isUserVisibleMount('/', false)).toBe(false);
    expect(isUserVisibleMount('/System/Volumes/Preboot', false)).toBe(false);
    expect(isUserVisibleMount('/System/Volumes/Data', false)).toBe(true);
    expect(isUserVisibleMount('/Volumes/CARD', false)).toBe(true);
    expect(isUserVisibleMount('/private/tmp/dit/mnt', false)).toBe(true);
    expect(isUserVisibleMount('/Volumes/x', true)).toBe(false);
    expect(isUserVisibleMount('', false)).toBe(false);
  });

  it('parses diskutil info for every captured device', () => {
    const t7 = info('info-disk4s1-usb-ssd-exfat-real.plist');
    expect(t7).toMatchObject({
      DeviceIdentifier: 'disk4s1',
      ParentWholeDisk: 'disk4',
      FilesystemType: 'exfat',
      BusProtocol: 'USB',
    });
    const data = info('info-disk3s5-data-real.plist');
    expect(data.APFSPhysicalStores).toEqual([{ APFSPhysicalStore: 'disk0s2' }]);
    expect(data.FreeSpace).toBe(0);
    expect(info('info-root-snapshot-real.plist').Writable).toBe(false);
  });

  it('rejects malformed output with a typed error', () => {
    expect(() =>
      parseDiskutilInfo('<plist><dict><key>Size</key><integer>1</integer></dict></plist>'),
    ).toThrow(expect.objectContaining({ code: 'INTERNAL' }) as Error);
    expect(() => parseDiskutilList('not xml')).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }) as Error,
    );
  });

  it('list signature changes when a volume appears', () => {
    const a = listSignature(parseDiskutilList(fixture('list-real.plist')));
    const b = listSignature(parseDiskutilList(fixture('synthetic-list-with-image.plist')));
    expect(a).not.toBe(b);
    expect(b).toContain('disk5s1=/Volumes/DITTEST');
  });

  it('maps hdiutil dev entries to image paths', () => {
    const m = parseHdiutilImages(fixture('synthetic-hdiutil-info.plist'));
    expect(m.get('disk5')).toBe('/private/tmp/dit-test/card.dmg');
    expect(m.get('disk5s1')).toBe('/private/tmp/dit-test/card.dmg');
  });

  it('parses mount output and finds network shares without leaking credentials', () => {
    const entries = parseMountOutput(MOUNT_TEXT);
    expect(entries).toHaveLength(6);
    expect(entries[0]).toMatchObject({ mountPoint: '/', fsType: 'apfs', local: true });
    const net = networkMounts(entries);
    expect(net.map((n) => n.mountPoint)).toEqual(['/Volumes/footage']);
    expect(networkShareKey(net[0]?.device ?? '')).toBe('//nas01._smb._tcp.local/footage');
  });
});

describe('classification', () => {
  const t7Whole = info('info-disk4-usb-ssd-whole-real.plist');
  const t7Vol = info('info-disk4s1-usb-ssd-exfat-real.plist');

  it.each([
    ['synthetic-image-whole.plist', 'synthetic-image-exfat-volume.plist', 'disk-image'],
    ['synthetic-sd-slot-whole.plist', 'synthetic-sd-slot-volume.plist', 'sd-card'],
    ['synthetic-usb-reader-whole.plist', 'synthetic-usb-reader-fat32-volume.plist', 'sd-card'],
    ['info-disk4-usb-ssd-whole-real.plist', 'info-disk4s1-usb-ssd-exfat-real.plist', 'ssd'],
    ['synthetic-usb-hdd-whole.plist', 'synthetic-usb-hdd-hfs-readonly-volume.plist', 'hdd'],
    ['info-disk0-internal-whole-real.plist', 'info-disk3s5-data-real.plist', 'internal-laptop'],
  ])('%s → %s', (whole, vol, kind) => {
    expect(classifyMacDisk(info(whole), info(vol), 'laptop')).toBe(kind);
  });

  it('internal disks follow the machine kind; unknown SolidState stays unknown', () => {
    expect(
      classifyMacDisk(
        info('info-disk0-internal-whole-real.plist'),
        info('info-disk3s5-data-real.plist'),
        'desktop',
      ),
    ).toBe('internal-desktop');
    const noSsd = { ...t7Whole };
    delete noSsd.SolidState;
    expect(classifyMacDisk(noSsd, t7Vol, 'laptop')).toBe('unknown');
  });

  it('builds VolumeInfo for the real USB SSD', () => {
    const v = buildMacVolumeInfo({
      volume: t7Vol,
      physical: t7Whole,
      physicalDiskKey: 'darwin:disk4',
      statfsFreeBytes: 123,
      machine: 'laptop',
    });
    expect(v).toEqual<VolumeInfo>({
      volumeKey: 'disk4s1',
      mountPath: '/Volumes/T7 Shield',
      label: 'T7 Shield',
      fsType: 'exfat',
      fsTypeRaw: 'exfat',
      volumeUuid: 'E55307E8-0CF5-338C-B40F-1CB3B2893EDE',
      volumeSerial: null,
      capacityBytes: 2000396321280,
      freeBytes: 123,
      readOnly: false,
      removable: true,
      internal: false,
      kind: 'ssd',
      physicalDiskKey: 'darwin:disk4',
      busProtocol: 'USB',
      isDiskImage: false,
      isNetwork: false,
    });
  });

  it('FAT32 card in a USB reader; read-only HFS+ HDD', () => {
    const fat = buildMacVolumeInfo({
      volume: info('synthetic-usb-reader-fat32-volume.plist'),
      physical: info('synthetic-usb-reader-whole.plist'),
      physicalDiskKey: 'darwin:disk7',
      statfsFreeBytes: null,
      machine: 'laptop',
    });
    expect(fat).toMatchObject({
      fsType: 'fat32',
      kind: 'sd-card',
      label: 'NO NAME',
      removable: true,
      freeBytes: 98114551808,
    });
    const hdd = buildMacVolumeInfo({
      volume: info('synthetic-usb-hdd-hfs-readonly-volume.plist'),
      physical: info('synthetic-usb-hdd-whole.plist'),
      physicalDiskKey: 'darwin:disk8',
      statfsFreeBytes: 1,
      machine: 'laptop',
    });
    expect(hdd).toMatchObject({ fsType: 'hfs+', kind: 'hdd', readOnly: true });
  });

  it('machine kind: MacBook model, battery, desktop', () => {
    expect(macMachineKind('MacBookPro18,3', '')).toBe('laptop');
    expect(macMachineKind('Mac15,12', ' -InternalBattery-0 (id=7077987)\t100%')).toBe('laptop');
    expect(macMachineKind('Mac14,13', "Now drawing from 'AC Power'\n")).toBe('desktop');
  });
});

describe('darwin provider (fake OS tools, fixtures only)', () => {
  it('lists internal Data + USB SSD + network share with physical keys and statfs free space', async () => {
    const { deps } = fakeDeps();
    const vols = await createDarwinProvider(deps).listVolumes();
    expect(vols.map((v) => [v.mountPath, v.kind, v.physicalDiskKey])).toEqual([
      ['/System/Volumes/Data', 'internal-laptop', 'darwin:disk0'],
      ['/Volumes/T7 Shield', 'ssd', 'darwin:disk4'],
      ['/Volumes/footage', 'network', 'net:nas01._smb._tcp.local'],
    ]);
    expect(vols[0]?.freeBytes).toBe(1000);
    expect(vols[2]).toMatchObject({
      isNetwork: true,
      volumeKey: 'net://nas01._smb._tcp.local/footage',
      fsType: 'smb',
      freeBytes: 5,
    });
    expect(JSON.stringify(vols)).not.toContain('secret');
  });

  it('resolves a disk image to the physical disk holding its image file', async () => {
    const { deps } = fakeDeps({ listFile: 'synthetic-list-with-image.plist' });
    const vols = await createDarwinProvider(deps).listVolumes();
    const img = vols.find((v) => v.volumeKey === 'disk5s1');
    expect(img).toMatchObject({
      kind: 'disk-image',
      isDiskImage: true,
      physicalDiskKey: 'darwin:disk0',
      label: 'DITTEST',
    });
    expect(img?.volumeUuid).toBe('A2AD48C0-E0A5-3920-94B6-A5C9CE380030');
  });

  it('skips a disk that vanished between list and info', async () => {
    const { deps } = fakeDeps({ missing: ['disk4s1'] });
    const vols = await createDarwinProvider(deps).listVolumes();
    expect(vols.map((v) => v.volumeKey)).not.toContain('disk4s1');
  });

  it('ejects with `diskutil eject` only after re-checking the device id; refuses internal disks', async () => {
    const { deps, calls } = fakeDeps();
    const p = createDarwinProvider(deps);
    const vols = await p.listVolumes();
    const t7 = vols.find((v) => v.volumeKey === 'disk4s1');
    if (t7 === undefined) throw new Error('fixture');
    await p.eject(t7);
    expect(calls.at(-1)).toEqual(['diskutil', 'eject', 'disk4s1']);

    const moved = { ...t7, mountPath: '/Volumes/Other' };
    await expect(p.eject(moved)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const internal = vols.find((v) => v.kind === 'internal-laptop');
    if (internal === undefined) throw new Error('fixture');
    await expect(p.eject(internal)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const net = vols.find((v) => v.isNetwork);
    if (net === undefined) throw new Error('fixture');
    await p.eject(net);
    expect(calls.at(-1)).toEqual(['diskutil', 'unmount', '/Volumes/footage']);
    expect(calls.filter((c) => c[1] === 'eject')).toHaveLength(1);
  });

  it('maps a dissented eject to LOCKED with the blocking process', () => {
    const v = { volumeKey: 'disk4s1', label: 'T7', mountPath: '/Volumes/T7' } as VolumeInfo;
    const e = ejectFailureError(
      'Unmount of disk4 failed: at least one volume could not be unmounted\nUnmount was dissented by PID 812 (/usr/bin/vim)',
      v,
    );
    expect(isDitError(e, 'LOCKED')).toBe(true);
    expect(e.details).toMatchObject({ pid: 812, process: '/usr/bin/vim' });
    expect(ejectFailureError('weird', v).code).toBe('INTERNAL');
  });

  it('preventSleep runs one caffeinate tied to our pid, killed after the last release', () => {
    const { deps, spawned, kills } = fakeDeps();
    const p = createDarwinProvider(deps);
    const a = p.preventSleep('copy');
    const b = p.preventSleep('verify');
    expect(spawned).toEqual([['caffeinate', '-i', '-m', '-w', '777']]);
    a.release();
    expect(kills).toHaveLength(0);
    b.release();
    expect(kills).toHaveLength(1);
  });

  it('machineKind uses sysctl + pmset and is cached', async () => {
    const { deps, calls } = fakeDeps();
    const p = createDarwinProvider(deps);
    expect(await p.machineKind()).toBe('laptop');
    expect(await p.machineKind()).toBe('laptop');
    expect(calls.filter((c) => c[0] === 'sysctl')).toHaveLength(1);
  });

  it('watchVolumes polls diskutil and fires when the volume set changes', async () => {
    vi.useFakeTimers();
    try {
      let listFile = 'list-real.plist';
      const { deps } = fakeDeps();
      const baseRun = deps.run;
      deps.run = (cmd, args, o) =>
        cmd === 'diskutil' && args[0] === 'list'
          ? Promise.resolve({ stdout: fixture(listFile), stderr: '' })
          : baseRun(cmd, args, o);
      const onChange = vi.fn();
      const w = createDarwinProvider(deps).watchVolumes(onChange);
      await vi.advanceTimersByTimeAsync(4000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(onChange).not.toHaveBeenCalled();
      listFile = 'synthetic-list-with-image.plist';
      await vi.advanceTimersByTimeAsync(4000);
      await vi.advanceTimersByTimeAsync(500);
      expect(onChange).toHaveBeenCalledTimes(1);
      w.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.runIf(process.platform === 'darwin')('darwin provider (live, read-only)', () => {
  it('lists volumes including the internal Data volume and reports the machine kind', async () => {
    const { createDarwinProvider: create } = await import('./provider.js');
    const p = create();
    const vols = await p.listVolumes();
    const data = vols.find((v) => v.mountPath === '/System/Volumes/Data');
    expect(data?.internal).toBe(true);
    expect(data?.kind).toMatch(/^internal-/);
    expect(data?.freeBytes).toBeGreaterThan(0);
    expect(['laptop', 'desktop']).toContain(await p.machineKind());
  }, 30_000);

  it('caffeinate starts for this process and stops on release', async () => {
    const { runCommand } = await import('../exec.js');
    const pattern = `caffeinate -i -m -w ${String(process.pid)}`;
    const running = () =>
      runCommand('pgrep', ['-f', pattern]).then(
        () => true,
        () => false,
      );
    const h = createDarwinProvider().preventSleep('test');
    await new Promise((r) => setTimeout(r, 300));
    expect(await running()).toBe(true);
    h.release();
    await new Promise((r) => setTimeout(r, 300));
    expect(await running()).toBe(false);
  }, 10_000);
});
