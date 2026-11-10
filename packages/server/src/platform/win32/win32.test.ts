import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VolumeInfo } from '@dit/shared';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner, HelperProcess } from '../exec.js';
import {
  busTypeCode,
  buildWinVolumes,
  driveTypeCode,
  mediaTypeCode,
  parseWinEjectResult,
  parseWinInventory,
  winMachineKind,
} from './inventory.js';
import { createWin32Provider, createWin32Watcher, type Win32Deps } from './provider.js';
import { ejectScript, INVENTORY_SCRIPT, powershellArgs, psQuote } from './scripts.js';

const FIX = nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const inventoryJson = fs.readFileSync(nodePath.join(FIX, 'inventory-laptop.json'), 'utf8');

const byMount = (vols: VolumeInfo[], m: string): VolumeInfo => {
  const v = vols.find((x) => x.mountPath === m);
  if (v === undefined) throw new Error(`no volume at ${m}`);
  return v;
};

describe('Windows inventory parsing (illustrative JSON fixture)', () => {
  const vols = buildWinVolumes(parseWinInventory(inventoryJson), 'laptop');

  it('keeps only volumes reachable by a path, with a filesystem and media', () => {
    expect(vols.map((v) => v.mountPath)).toEqual([
      'C:\\',
      'D:\\Mounts\\Media\\',
      'E:\\',
      'F:\\',
      'G:\\',
      'H:\\',
      'Z:\\',
    ]);
  });

  it('system NVMe disk → internal-laptop', () => {
    expect(byMount(vols, 'C:\\')).toMatchObject({
      kind: 'internal-laptop',
      internal: true,
      removable: false,
      fsType: 'ntfs',
      busProtocol: 'NVMe',
      physicalDiskKey: 'win:eui.0025385B11223344',
      volumeUuid: null,
      volumeSerial: 'B4900032',
    });
  });

  it('removable exFAT card: serial → the macOS VolumeUUID (cross-OS card id)', () => {
    expect(byMount(vols, 'E:\\')).toMatchObject({
      volumeKey: '\\\\?\\Volume{3f2504e0-4f89-11d3-9a0c-0305e82c3301}\\',
      kind: 'sd-card',
      removable: true,
      label: 'EOS_DIGITAL',
      fsType: 'exfat',
      volumeSerial: '6AF2A23B',
      volumeUuid: 'A2AD48C0-E0A5-3920-94B6-A5C9CE380030',
      capacityBytes: 127831113728,
      freeBytes: 98114551808,
      busProtocol: 'USB',
    });
  });

  it('USB SSD (enum names accepted), read-only USB HDD by spindle speed, VHD as disk image', () => {
    expect(byMount(vols, 'F:\\')).toMatchObject({
      kind: 'ssd',
      removable: true,
      physicalDiskKey: 'win:T7SERIAL0001',
    });
    expect(byMount(vols, 'G:\\')).toMatchObject({
      kind: 'hdd',
      readOnly: true,
      physicalDiskKey: 'win:disk5',
    });
    expect(byMount(vols, 'H:\\')).toMatchObject({
      kind: 'disk-image',
      isDiskImage: true,
      fsType: 'fat32',
      volumeSerial: '69AD1C1C',
      volumeUuid: null, // FAT needs the boot-sector sector count
      physicalDiskKey: null,
    });
  });

  it('folder-mounted volume and mapped network drive', () => {
    expect(byMount(vols, 'D:\\Mounts\\Media\\')).toMatchObject({
      kind: 'ssd',
      physicalDiskKey: 'win:T7SERIAL0001',
    });
    expect(byMount(vols, 'Z:\\')).toMatchObject({
      kind: 'network',
      isNetwork: true,
      volumeKey: 'net:\\\\nas01\\footage',
      physicalDiskKey: 'net:nas01',
      label: 'footage',
    });
  });

  it('normalizes CIM enums given as numbers, numeric strings or names', () => {
    expect(busTypeCode('USB')).toBe(7);
    expect(busTypeCode('File Backed Virtual')).toBe(15);
    expect(busTypeCode('17')).toBe(17);
    expect(busTypeCode(null)).toBe(0);
    expect(driveTypeCode('Removable')).toBe(2);
    expect(mediaTypeCode('HDD')).toBe(3);
    expect(mediaTypeCode(4)).toBe(4);
  });

  it('rejects bad JSON and unexpected shapes with typed errors', () => {
    expect(() => parseWinInventory('nope')).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }) as Error,
    );
    expect(() => parseWinInventory('{"volumes":[]}')).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }) as Error,
    );
  });

  it('machine kind from chassis types and batteries', () => {
    expect(winMachineKind('{"chassis":[10],"batteries":1}')).toBe('laptop');
    expect(winMachineKind('{"chassis":3,"batteries":0}')).toBe('desktop');
    expect(winMachineKind('{"chassis":[3],"batteries":1}')).toBe('desktop');
    expect(winMachineKind('{"chassis":[2],"batteries":1}')).toBe('laptop');
    expect(winMachineKind('{"chassis":null}')).toBe('desktop');
  });
});

describe('eject result', () => {
  const v = { volumeKey: '\\\\?\\Volume{x}\\', label: 'CARD', mountPath: 'E:\\' };
  it('ok → resolves; veto → LOCKED; missing device → NOT_FOUND; other → INTERNAL', () => {
    expect(() => {
      parseWinEjectResult('{"ok":true}', v);
    }).not.toThrow();
    expect(() => {
      parseWinEjectResult(
        '{"ok":false,"stage":"eject","cr":23,"vetoType":5,"vetoName":"\\\\Device\\\\HarddiskVolume7"}',
        v,
      );
    }).toThrow(
      expect.objectContaining({
        code: 'LOCKED',
        details: expect.objectContaining({ vetoReason: 'OutstandingOpen' }) as object,
      }) as Error,
    );
    expect(() => {
      parseWinEjectResult('{"ok":false,"stage":"eject","cr":23,"vetoType":0}', v);
    }).toThrow(expect.objectContaining({ code: 'LOCKED' }) as Error);
    expect(() => {
      parseWinEjectResult('{"ok":false,"stage":"partition"}', v);
    }).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }) as Error);
    expect(() => {
      parseWinEjectResult('{"ok":false,"stage":"locate","cr":13}', v);
    }).toThrow(expect.objectContaining({ code: 'INTERNAL' }) as Error);
  });
});

describe('PowerShell scripts', () => {
  it('encodes scripts as UTF-16LE base64 (no quoting through the command line)', () => {
    const args = powershellArgs('Write-Output "ă"');
    expect(args.slice(0, 6)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
    ]);
    expect(Buffer.from(args[6] ?? '', 'base64').toString('utf16le')).toBe('Write-Output "ă"');
  });
  it('quotes values as single-quoted literals', () => {
    expect(psQuote("a'b")).toBe("'a''b'");
    expect(ejectScript("\\\\?\\Volume{x}'\\")).toContain("$volPath = '\\\\?\\Volume{x}''\\'");
  });
  it('inventory script uses raw enum values and wraps arrays', () => {
    expect(INVENTORY_SCRIPT).toContain("Raw $_ 'BusType'");
    expect(INVENTORY_SCRIPT).toContain('ConvertTo-Json -InputObject $out');
  });
});

function fakeDeps(): {
  deps: Win32Deps;
  calls: string[][];
  helpers: (HelperProcess & {
    emit(l: string): void;
    lines: string[];
    killed: boolean;
    exit(): void;
  })[];
} {
  const calls: string[][] = [];
  const helpers: (HelperProcess & {
    emit(l: string): void;
    lines: string[];
    killed: boolean;
    exit(): void;
  })[] = [];
  const run: CommandRunner = (cmd, args) => {
    const script = Buffer.from(args[args.length - 1] ?? '', 'base64').toString('utf16le');
    calls.push([cmd, script]);
    if (script.includes('MSFT_Volume') && script.includes('networkDrives'))
      return Promise.resolve({
        stdout: `\r\n${inventoryJson.replace(/\n/g, ' ')}\r\n`,
        stderr: '',
      });
    if (script.includes('Win32_SystemEnclosure'))
      return Promise.resolve({ stdout: '{"chassis":[10],"batteries":1}\r\n', stderr: '' });
    if (script.includes('CM_Request_Device_EjectW'))
      return Promise.resolve({ stdout: '{"ok":true}\r\n', stderr: '' });
    return Promise.reject(new Error('unexpected script'));
  };
  let now = 0;
  const deps: Win32Deps = {
    run,
    spawn: () => {
      let onLine: (l: string) => void = () => undefined;
      let onExit: (c: number | null) => void = () => undefined;
      const h = {
        pid: 1,
        lines: [] as string[],
        killed: false,
        writeLine(l: string) {
          h.lines.push(l);
        },
        onLine(l: (line: string) => void) {
          onLine = l;
        },
        onExit(l: (c: number | null) => void) {
          onExit = l;
        },
        kill() {
          h.killed = true;
        },
        emit(l: string) {
          now += 4000;
          onLine(l);
        },
        exit() {
          onExit(1);
        },
      };
      helpers.push(h);
      return h;
    },
    pollIntervalMs: 4000,
    now: () => now,
  };
  return { deps, calls, helpers };
}

describe('win32 provider (fake PowerShell)', () => {
  it('listVolumes runs the inventory script and builds volumes', async () => {
    const { deps } = fakeDeps();
    const vols = await createWin32Provider(deps).listVolumes();
    expect(byMount(vols, 'C:\\').kind).toBe('internal-laptop');
  });

  it('eject runs the CM_Request_Device_EjectW script for local volumes only', async () => {
    const { deps, calls } = fakeDeps();
    const p = createWin32Provider(deps);
    const vols = await p.listVolumes();
    await p.eject(byMount(vols, 'E:\\'));
    expect(calls.at(-1)?.[1]).toContain('Volume{3f2504e0-4f89-11d3-9a0c-0305e82c3301}');
    expect(calls.at(-1)?.[1]).not.toContain('mountvol');
    await expect(p.eject(byMount(vols, 'C:\\'))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(p.eject(byMount(vols, 'Z:\\'))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('preventSleep keeps one holder and releases it through stdin', () => {
    vi.useFakeTimers();
    try {
      const { deps, helpers } = fakeDeps();
      const p = createWin32Provider(deps);
      const a = p.preventSleep('a');
      const b = p.preventSleep('b');
      expect(helpers).toHaveLength(1);
      a.release();
      expect(helpers[0]?.lines).toEqual([]);
      b.release();
      expect(helpers[0]?.lines).toEqual(['release']);
      vi.advanceTimersByTime(2000);
      expect(helpers[0]?.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('watcher fires on a changed signature line and after a long gap; restarts a dead agent', () => {
    vi.useFakeTimers();
    try {
      const { deps, helpers } = fakeDeps();
      const onChange = vi.fn();
      const w = createWin32Watcher(deps, onChange);
      const agent = helpers[0];
      if (agent === undefined) throw new Error('no agent');
      agent.emit('C|vol1');
      agent.emit('C|vol1');
      expect(onChange).not.toHaveBeenCalled();
      agent.emit('C|vol1;E|card');
      expect(onChange).toHaveBeenCalledTimes(1);
      agent.exit();
      vi.advanceTimersByTime(4000);
      expect(helpers).toHaveLength(2);
      w.close();
      expect(helpers[1]?.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.runIf(process.platform === 'win32')('win32 provider (live, read-only)', () => {
  it('lists volumes (system drive internal) and reports the machine kind', async () => {
    const p = createWin32Provider();
    const vols = await p.listVolumes();
    const sys = vols.find(
      (v) => v.mountPath.toUpperCase() === `${(process.env.SystemDrive ?? 'C:').toUpperCase()}\\`,
    );
    expect(sys?.internal).toBe(true);
    expect(['laptop', 'desktop']).toContain(await p.machineKind());
  }, 120_000);
});
