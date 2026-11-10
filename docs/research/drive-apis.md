# Drive APIs research: detection, identity, events, eject, sleep

Research for DIT Ingest (Node/TypeScript, macOS + Windows). The app runs OS tools and parses their output. This document lists every field the parsers need, with real values where we could capture them.

**Labels used below**

- **[verified]**: captured on the research machine: MacBook Air M3 (`Mac15,12`), macOS 15.7.4 (24G517), arm64, on 2026-11-09. All commands were read-only, except for attaching and detaching our own temporary 64 MB / 16 MB disk images in `/private/tmp/claude-501/dit-research/` (deleted afterwards).
- **[docs]**: from Microsoft Learn or Apple man pages (URLs in [Sources](#sources)).
- **[unverified]**: inferred, or taken from public reports. Must be checked on real hardware or on the Windows CI runner before we rely on it.

The research Mac has no SD slot (`system_profiler SPCardReaderDataType` is empty) and no external drives were connected. So every USB, SD and Thunderbolt value is **[unverified]**. No PowerShell was available, so **every Windows JSON sample is illustrative**: the field names and types come from the docs, but the values are made up. Section [8](#8-what-to-verify-next) lists the captures still needed.

---

## TL;DR (decisions this research supports)

1. **macOS inventory:** run `diskutil list -plist` and `diskutil info -plist <id>`, convert with `plutil -convert json -r -o - -`, then `JSON.parse`. `list` takes 30–70 ms and `info` about 160 ms. `-plist` and `-all` cannot be combined (the tool says so itself).
2. **macOS card serial:** for FAT and exFAT, `VolumeUUID` is a deterministic MD5 (UUID v3) hash of the on-disk volume serial **[verified]**. FAT also mixes in the total sector count. The raw serial itself needs root, because `/dev/rdisk*` is `root:operator 0640`. Use `VolumeUUID` as the card's "serial ID" on Mac. On Windows, compute the same UUID from `Win32_Volume.SerialNumber` so a card matches across both OSes (code in §1.5).
3. **macOS mount events:** use `fs.watch('/Volumes')` as a low-latency trigger, debounce it, then diff against `diskutil list -plist`. Add a reconciliation poll every 3–5 s and a rescan on wake. Do **not** parse `diskutil activity`: its man page says "this output must never be parsed".
4. **Windows:** run one long-lived `powershell.exe` agent (Windows PowerShell 5.1 is always installed) that emits UTF-8 NDJSON. For the inventory, read `MSFT_Volume`, `MSFT_Partition`, `MSFT_Disk` and `MSFT_PhysicalDisk` through `Get-CimInstance`, plus `Win32_Volume` for `SerialNumber`. For events, use `Register-CimIndicationEvent Win32_VolumeChangeEvent` together with a reconciliation poll. Read enums as raw numbers.
5. **Windows eject:** call `CM_Request_Device_EjectW` with a veto buffer, through P/Invoke or `koffi`. It never forces, shows no UI and reports who blocked the eject. **Never** use `mountvol /p`: it force-closes open handles and takes the volume offline. The Shell `InvokeVerb("Eject")` is fire-and-forget, so only use it as a fallback.
6. **Sleep prevention:**
   - macOS: `caffeinate -i -w <nodePid>`. It releases automatically when Node exits **[verified]**.
   - Windows: call `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)` on a thread that stays alive. That means a holder PowerShell process blocking on stdin, or a *synchronous* `koffi` call on Node's main thread.
   - Neither OS stops sleep when a laptop lid is closed.

---

## 1. macOS: `diskutil`

### 1.1 Calling it from Node

```ts
// Convert plist to JSON with Apple's plutil; no npm dependency needed.
// plutil -convert json fails on <data>/<date> values. diskutil list/info output has none,
// so fall back to an XML plist parser only if that ever changes.
const xml = await run('diskutil', ['info', '-plist', idOrMountPoint]);
const json = await run('plutil', ['-convert', 'json', '-r', '-o', '-', '-'], { input: xml });
const info = JSON.parse(json) as MacDiskInfo;
```

- `diskutil info` accepts `diskNsM`, `/dev/diskN`, a mount point (`/Volumes/X`), a `file://` URL, a media or partition UUID, or a volume name **[docs, man diskutil "DEVICES"]**.
- It **does not** accept an arbitrary sub-folder. `diskutil info /Users/<user>/Documents/Coding` fails with `Could not find disk:` **[verified]**. To go from a path to a device, see §1.8.
- `diskutil info -plist -all` is rejected with: "You cannot specify both -plist and -all. Instead, use "diskutil list -plist" to gather disks and use "diskutil info -plist <disk>" for each disk." **[verified]**
- Timing on this Mac: `diskutil list -plist` takes 0.03–0.07 s and `diskutil info -plist disk3s5` about 0.16 s **[verified]**.

### 1.2 `diskutil list -plist` **[verified]**

Top-level keys: `AllDisks: string[]`, `AllDisksAndPartitions: Entry[]`, `VolumesFromDisks: string[]`, `WholeDisks: string[]`.

Excerpt from the internal disk (Apple Silicon: physical disk `disk0`, plus APFS containers `disk1`/`disk2`/`disk3` synthesized on top of it):

```json
{
  "Content": "GUID_partition_scheme", "DeviceIdentifier": "disk0", "OSInternal": false,
  "Partitions": [
    { "Content": "Apple_APFS_ISC", "DeviceIdentifier": "disk0s1", "DiskUUID": "525D5312-A8A4-4423-9C64-4AA8644865BE", "Size": 524288000 },
    { "Content": "Apple_APFS", "DeviceIdentifier": "disk0s2", "DiskUUID": "4D9DA9D6-EE00-46FC-BA0E-2C1044372B85", "Size": 494384795648 },
    { "Content": "Apple_APFS_Recovery", "DeviceIdentifier": "disk0s3", "DiskUUID": "FC1B8FD0-A44C-4325-967E-18802C5E5069", "Size": 5368664064 }
  ],
  "Size": 500277792768
},
{
  "APFSPhysicalStores": [{ "DeviceIdentifier": "disk0s2" }],
  "APFSVolumes": [
    { "CapacityInUse": 446253912064, "DeviceIdentifier": "disk3s5", "DiskUUID": "CE6DE88C-CBD0-46D8-94A0-E3ABA315408F",
      "MountedSnapshots": [], "MountPoint": "/System/Volumes/Data", "OSInternal": false,
      "Size": 494384795648, "VolumeName": "Data", "VolumeUUID": "CE6DE88C-CBD0-46D8-94A0-E3ABA315408F" }
  ],
  "Content": "Apple_APFS_Container", "DeviceIdentifier": "disk3", "OSInternal": false, "Partitions": [], "Size": 494384795648
}
```

The exFAT disk image while attached (`diskutil list -plist external`):

```json
{ "AllDisks": ["disk4", "disk4s1"],
  "AllDisksAndPartitions": [ {
    "Content": "FDisk_partition_scheme", "DeviceIdentifier": "disk4", "OSInternal": false,
    "Partitions": [ { "Content": "Windows_NTFS", "DeviceIdentifier": "disk4s1", "MountPoint": "/Volumes/DITTEST",
                      "Size": 67108352, "VolumeName": "DITTEST", "VolumeUUID": "A2AD48C0-E0A5-3920-94B6-A5C9CE380030" } ],
    "Size": 67108864 } ],
  "VolumesFromDisks": ["DITTEST"], "WholeDisks": ["disk4"] }
```

Notes:

- Filters: `diskutil list -plist external`, `internal`, `physical`, `virtual` **[docs]**. Polling `external` is cheaper and filters out system volumes.
- `OSInternal: true` marks system-internal APFS volumes (Preboot, xART, Update and similar). Hide those.
- MBR partitions have **no `DiskUUID`**. Only GPT partitions and APFS volumes do.
- `Content: "Windows_NTFS"` on an **exFAT** partition is just the MBR type byte (0x07). Never infer the filesystem from `Content`. Use `FilesystemType` from `info` instead.

### 1.3 `diskutil info -plist`: keys the app needs

Columns: **Int.** = the internal Apple SSD, using `disk0` (whole disk) and `disk3s5` (Data volume). **exFAT** = `disk4s1` on the exFAT image. **FAT32** = `disk4s1` on the FAT32 image. All values below are **[verified]**. A dash means the key is absent.

| Key | TS type | Int. (`disk0` / `disk3s5`) | exFAT img (`disk4s1`) | FAT32 img (`disk4s1`) | Notes |
| --- | --- | --- | --- | --- | --- |
| `DeviceIdentifier` | `string` | `disk0` / `disk3s5` | `disk4s1` | `disk4s1` | BSD name. **Not stable across reconnects.** |
| `DeviceNode` | `string` | `/dev/disk0` | `/dev/disk4s1` | same | |
| `ParentWholeDisk` | `string` | `disk0` / `disk3` | `disk4` | `disk4` | For APFS volumes this is the *synthesized container* (`disk3`), not the physical disk. See §1.8. |
| `WholeDisk` | `boolean` | `true` / `false` | `false` | `false` | |
| `VolumeName` | `string` | `""` / `Data` | `DITTEST` | `DITFAT` | `""` on whole disks. |
| `VolumeUUID` | `string?` | absent / `CE6DE88C-…` | `A2AD48C0-E0A5-3920-94B6-A5C9CE380030` | `D68C5653-B4E6-387C-8DD8-7B6843543545` | FAT/exFAT: derived from the serial (§1.5). Absent on whole disks. |
| `DiskUUID` | `string?` | absent / `CE6DE88C-…` (= VolumeUUID for APFS) | absent (MBR) | absent (MBR) | GPT partition GUID or APFS volume UUID. |
| `FilesystemType` | `string?` | absent / `apfs` | `exfat` | `msdos` | Machine name. Use this one. |
| `FilesystemName` | `string?` | absent / `APFS` | `ExFAT` | `MS-DOS FAT32` | FAT16 image: `MS-DOS FAT16`. |
| `FilesystemUserVisibleName` | `string?` | absent / `APFS` | `ExFAT` | `MS-DOS (FAT32)` | Display name. |
| `Content` | `string` | `GUID_partition_scheme` / APFS type GUID | `Windows_NTFS` (!) | `DOS_FAT_32` | Partition type. Unreliable for the filesystem. |
| `Size` | `number` | `500277792768` / `494384795648` | `67108352` | `67108352` | Partition or whole-disk size in bytes. **Best "capacity" signal.** |
| `TotalSize` | `number` | `500277792768` / `494384795648` | `66977792` | `66059776` | Filesystem size for FAT/exFAT. Container size for APFS. |
| `VolumeSize` | `number` | `0` / `0` | `66977792` | `66059776` | 0 for APFS. |
| `IOKitSize` | `number` | `500277792768` | `67108352` | `67108352` | |
| `FreeSpace` | `number` | `0` / **`0`** | `66957312` | `66058752` | **Always 0 on APFS volumes.** |
| `APFSContainerFree` | `number?` | absent / `6766583808` | absent | absent | APFS only. Excludes purgeable space. |
| `APFSContainerReference` | `string?` | absent / `disk3` | absent | absent | |
| `APFSPhysicalStores` | `{APFSPhysicalStore: string}[]?` | absent / `[{"APFSPhysicalStore":"disk0s2"}]` | absent | absent | Path to the physical disk (§1.8). |
| `CapacityInUse` | `number?` | absent / `446311043072` | absent | absent | APFS only. |
| `MountPoint` | `string` | `""` / `/System/Volumes/Data` | `/Volumes/DITTEST` | `/Volumes/DITFAT` | `""` when not mounted. |
| `Removable` | `boolean` | `false` | `true` | `true` | |
| `RemovableMedia` | `boolean` | `false` | `true` | `true` | Media can be taken out of the device (cards). |
| `RemovableMediaOrExternalDevice` | `boolean` | `false` | `true` | `true` | `true` for any external disk. |
| `Ejectable` | `boolean` | `false` | `true` | `true` | |
| `EjectableOnly` | `boolean` | `false` | `true` | `true` | |
| `Internal` | `boolean` | `true` | `false` | `false` | "Device Location: Internal" in the text output. |
| `SolidState` | `boolean?` | `true` | **absent** | absent | Absent means unknown. Treat as optional. |
| `BusProtocol` | `string` | **`Apple Fabric`** | **`Disk Image`** | `Disk Image` | Apple Silicon internal storage reports `Apple Fabric`, not `PCI-Express`. Treat as an open string (§1.3.1). |
| `Writable` | `boolean` | `true` / `true` | `true` | `true` | |
| `WritableMedia` | `boolean` | `true` | `true` | `true` | |
| `WritableVolume` | `boolean` | `false` / `true` | `true` | `true` | Sealed system snapshot `/`: `Writable:false`. |
| `MediaName` | `string` | `APPLE SSD AP0512Z` / `""` | `""` (partition); whole disk: `Disk Image` | `""` | Model string on whole disks. |
| `IORegistryEntryName` | `string` | `APPLE SSD AP0512Z Media` | `Untitled 1`; whole disk: `Apple read/write Media` | `Untitled 1` | |
| `DeviceTreePath` | `string?` | `IODeviceTree:/arm-io@10F00000/ans@F9400000/iop-ans-nub/AppleANS3NVMeController` | **`IODeviceTree:/`** | `IODeviceTree:/` | Absent on many USB devices **[unverified]**. |
| `VirtualOrPhysical` | `"Physical" \| "Virtual" \| "Unknown"`? | **`Unknown`** (disk0) / absent | whole disk `disk4`: `Virtual` | — | Whole disks only. The APFS container `disk3` is also `Virtual`. Don't rely on it. |
| `DeviceBlockSize` | `number` | `4096` | `512` | `512` | |
| `VolumeAllocationBlockSize` | `number?` | absent / `4096` | `512` | `512` | Cluster size. |
| `SMARTStatus` | `string` | `Verified` | `Not Supported` | `Not Supported` | |
| `OSInternalMedia` | `boolean` | `false` | `false` | `false` | |
| `PartitionMapPartitionOffset` | `number?` | `disk0s2`: `524312576` | `512` | `512` | |

Other values observed:

- Whole disk `disk4` of the image: `Content: "FDisk_partition_scheme"`, `MediaName: "Disk Image"`, `Size: 67108864`.
- The root `/` (`disk3s1s1`) has `"Sealed": "Broken"`, `Writable: false` and `APFSSnapshot: true`.
- The `SMARTDeviceSpecificKeysMayVaryNotGuaranteed` dictionary holds NVMe health counters. It is useful for drive health, but out of scope here.

**Free space.**

- For APFS, `FreeSpace` is 0 and `APFSContainerFree` (6,766,583,808) ignores purgeable space. `system_profiler` reported 6,373,154,816 at almost the same moment.
- Recommended source: Node's `fs.statfs(mountPoint)`, using `bavail * bsize`. That is what we can actually write. It gave 6,354,571,264 here, and works on APFS and exFAT **[verified]**.
- For exFAT/FAT, `FreeSpace` matches `statfs` closely.

#### 1.3.1 `BusProtocol` values

| Value | Seen? | Meaning for us |
| --- | --- | --- |
| `Apple Fabric` | **[verified]** Apple Silicon internal SSD | internal |
| `Disk Image` | **[verified]** hdiutil images | disk image (dev/test only) |
| `PCI-Express` | [unverified] Intel Mac internal NVMe; Thunderbolt NVMe enclosures; Thunderbolt CFexpress readers | internal if `Internal`, otherwise external SSD |
| `USB` | [unverified] USB SSD/HDD, USB card readers, internal USB readers on older Intel MacBook Pros | see §1.6 |
| `Secure Digital` | [unverified, forum report] built-in SDXC slot | SD card |
| `SATA`, `Thunderbolt`, `FireWire`, `SAS`, `PCI` | [unverified] older or rare hardware | by `Internal`/`SolidState` |

### 1.4 Telling a disk image from a real device

- **`BusProtocol === "Disk Image"`** is the decisive key, and it is present on both the whole disk and its partitions **[verified]**. Supporting signs:
  - `MediaName: "Disk Image"` on the whole disk.
  - `DeviceTreePath: "IODeviceTree:/"`.
  - `SMARTStatus: "Not Supported"`.
  - `VirtualOrPhysical: "Virtual"` on the whole disk. APFS containers are also `Virtual`, so this key alone proves nothing.
- `hdiutil info -plist` lists every attached image with `image-path`, `owner-uid` and `system-entities[].dev-entry` / `mount-point` **[verified]**. Use it to find the backing file, which matters for the "same physical drive" check in §5.
- Gotchas:
  - `hdiutil create -fs …` itself briefly attaches the new image to format it. `diskutil activity` showed `disk4` appearing and disappearing during `create` **[verified]**. Watchers must tolerate disks that appear and vanish within about 0.1 s.
  - Image device nodes belong to the user who attached them (`brw-r----- <user> staff /dev/disk4s1`) **[verified]**. That makes images readable in tests without root, unlike real devices.
  - Mount flags of FAT/exFAT images on macOS 15 include `fskit`, because FAT/exFAT now run as user-space FSKit modules: `/dev/disk4s1 on /Volumes/DITTEST (exfat, local, nodev, nosuid, noowners, noatime, nobrowse, fskit, mounted by <user>)` **[verified]**.

### 1.5 FAT/exFAT `VolumeUUID` is derived from the volume serial **[verified]**

We read the boot sector from our own image *file* (not from a device) and searched for which bytes reproduce the UUID macOS reports.

| FS | Formula (UUID v3: MD5, then set the version and variant bits) | Test vector |
| --- | --- | --- |
| exFAT | `MD5(NS ‖ VolumeSerialNumber[4 bytes as stored, LE])` (serial at boot-sector offset 100) | serial `0x6AF2A23B` (bytes `3b a2 f2 6a`, Windows shows `6AF2-A23B`) → `A2AD48C0-E0A5-3920-94B6-A5C9CE380030` |
| FAT32 | `MD5(NS ‖ BS_VolID[4, LE] ‖ totalSectors[uint32 LE])` (VolID at offset 67, `BPB_TotSec32` at offset 32) | serial `0x69AD1C1C`, TotSec32 `131070` → `D68C5653-B4E6-387C-8DD8-7B6843543545` |
| FAT12/16 | same as FAT32, with `totalSectors = BPB_TotSec16` (offset 19) when it is non-zero, else `BPB_TotSec32` | serial `0x97151C1D`, TotSec16 `32767` → `6902CF7E-E50E-31D3-82F0-00FDA55EFB86` |

`NS` = `B3E20F39-F292-11D6-97A4-00306543ECAC`. This is the same namespace macOS uses for HFS volume UUIDs. All three vectors were reproduced with the Node code below:

```ts
import { createHash } from 'node:crypto';
const NS = Buffer.from('B3E20F39F29211D697A400306543ECAC', 'hex');

/** macOS-style VolumeUUID for exFAT (totalSectors omitted) or FAT12/16/32 (totalSectors required). */
export function macFatVolumeUuid(serial: number, totalSectors?: number): string {
  const parts = [NS, u32le(serial)];
  if (totalSectors !== undefined) parts.push(u32le(totalSectors));
  const h = createHash('md5').update(Buffer.concat(parts)).digest();
  h[6] = (h[6] & 0x0f) | 0x30; // version 3
  h[8] = (h[8] & 0x3f) | 0x80; // RFC 4122 variant
  const x = h.toString('hex').toUpperCase();
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
```

Consequences for card identity:

- `VolumeUUID` is exactly as stable as the serial. Reformatting changes it, and two cards with the same serial collide. The UUID carries no more information than the serial (32 bits; for FAT, plus the size).
- **The raw serial cannot be read on macOS without root.**
  - Device nodes for real media are `root:operator 0640` (`/dev/disk0`, `/dev/rdisk0`), and the user is not in `operator` **[verified]**.
  - `diskutil` and `system_profiler` only expose the UUID.
  - `msdos.util -k` / `exfat.util -k` read the raw device too [unverified], so they need root as well.
  - Reversing the hash means brute-forcing 2^32 MD5s (minutes to hours), which is not worth it.
- **Matching a card across macOS and Windows still works.** Use the macOS-style UUID as the canonical `fsSerialUuid`:
  - On Windows, compute it from `Win32_Volume.SerialNumber` (§3.3).
  - On macOS, a serial recorded by Windows can be checked against the current `VolumeUUID` with the same function.
  - For **exFAT** the computation is exact.
  - For **FAT** it needs the boot-sector total sector count. **Do not use partition size as a proxy:** our FAT32 partition held 131071 sectors, but `BPB_TotSec32` was 131070 **[verified]**.
  - On Windows, read sector 0 of `\\.\E:`. Whether that works without admin rights is unverified. Otherwise, try candidates from `floor(partitionSize/512)` down to about 64 sectors below it, and accept only a match against an already-known UUID.
- `VolumeUUID` can be absent. That happens when the serial is 0, or for FAT12/16 without the extended boot signature [unverified]. Fall back to label + capacity + content fingerprint, as the spec already plans.

### 1.6 SD cards: built-in slot vs USB reader

| Situation | Expected keys | Status |
| --- | --- | --- |
| Built-in SDXC slot (MacBook Pro 14/16 2021+, Mac Studio, Mac mini 2018+, iMac) | `BusProtocol: "Secure Digital"`, `Internal: true`, `RemovableMedia: true`, `Ejectable: true`; whole-disk `MediaName` like `"Built In SDXC Reader"` | [unverified]: forum report from macOS 10.15. This Mac has no slot. |
| Older Intel MacBook Pro slot (USB-attached internally) | `BusProtocol: "USB"`, `Internal: true`, `RemovableMedia: true`, `MediaName` like `"APPLE SD Card Reader"` | [unverified] |
| USB card reader | `BusProtocol: "USB"`, `Internal: false`, `RemovableMedia: true`, `Removable: true`, `Ejectable: true`; `MediaName` is the reader firmware string (e.g. `"SD Card Reader"`, `"Generic- SD/MMC"`). Multi-slot readers expose one whole disk per slot that holds a card. | [unverified] |
| Thunderbolt/USB CFexpress Type B reader | Often `BusProtocol: "PCI-Express"` or `"USB"`, **`RemovableMedia: false`** (NVMe behind a bridge), `SolidState: true` | [unverified]. Looks like an external SSD, so classification must also use content (DCIM/PRIVATE/CLIPS folders, the registry). |
| Disk image (our tests) | `BusProtocol: "Disk Image"`, `RemovableMedia: true` | **[verified]** |

**Icon classification (macOS)**, evaluated on the *physical whole disk*:

1. `BusProtocol === "Disk Image"` → `diskImage`. In dev/test mode an env flag can treat it as a card.
2. Not in `diskutil` but present in `mount` without the `local` flag → `network` (§6).
3. `BusProtocol === "Secure Digital"` or `RemovableMedia === true` → `sdCard`. Use `memoryCard` when `MediaName` suggests CF/CFexpress/XQD.
4. `Internal === true` → `internal`. Laptop vs desktop: `system_profiler SPHardwareDataType -json` → `machine_name` (`"MacBook Air"` **[verified]**), or `pmset -g batt` showing an `InternalBattery`.
5. `SolidState === true` → `ssd`; `SolidState === false` → `hdd`; absent → `externalUnknown` (generic drive icon).
6. Content override: a volume with camera folders (`DCIM/`, `PRIVATE/M4ROOT`, `CLIPS`, …) and no `_DIT/drive.json` is offered as a source card, whatever the bus.

### 1.7 Network volumes (macOS)

Network shares do not appear in `diskutil list`, and `diskutil info /Volumes/<share>` returns "Could not find disk". Parse `/sbin/mount` instead:

```
<device> on <mountpoint> (<fstype>, <flag>, <flag>, …)
```

- Regex: `^(.+?) on (.+) \(([^,()]+)(?:, ([^()]*))?\)$`.
- Every local mount on this machine carries the `local` flag **[verified]**. Network types: `smbfs`, `afpfs`, `nfs`, `webdav`, `ftp`. Treat FUSE/third-party types (`macfuse`, `osxfuse`, `dfsfuse_DFS`) as remote or virtual.
- Rule: `fstype ∈ {smbfs, afpfs, nfs, webdav, ftp}` **or** no `local` flag → network.
- A path's `st_dev` that matches no `/dev/disk*` node (§1.8) is a second hint.

### 1.8 Path → volume → physical disk (macOS)

- `stat -f '%Sd' <path>` prints `disk3s5` **[verified]**.
- Pure Node: `fs.statSync(path).dev` equals `fs.statSync('/dev/diskNsM').rdev`. Example: `16777233` = `/dev/disk3s5` **[verified]**. Stat-ing `/dev` nodes needs no read permission.
- `/`, `/System` and `/Users/...` all map to `disk3s5` because of the APFS volume-group firmlinks **[verified]**.
- **To resolve the physical disk:**
  1. Take the volume's `ParentWholeDisk`.
  2. If that whole disk has `APFSPhysicalStores` (it is an APFS container), take each `APFSPhysicalStore` (e.g. `disk0s2`), then *its* `ParentWholeDisk` (`disk0`).
  3. If the whole disk is a `Disk Image`, follow `hdiutil info` → `image-path` → that file's volume, recursively.
  4. AppleRAID, CoreStorage and Fusion can have several physical members. Return a **set** of physical disks.

---

## 2. macOS mount and unmount events from Node (no native code)

Experiment **[verified]**: we ran `fs.watch('/Volumes')` and `diskutil activity` at the same time, then attached and detached an image with `hdiutil attach -nobrowse`.

| Time (Disk Arbitration) | `diskutil activity` | `fs.watch('/Volumes')` |
| --- | --- | --- |
| 20:49:14.642 | `***DiskAppeared ('disk4s1', DAVolumePath = '<null>', DAVolumeKind = 'exfat', DAVolumeName = 'DITTEST')` | – |
| 20:49:14.938 | `***DiskDescriptionChanged ('disk4s1', DAVolumePath = 'file:///Volumes/DITTEST/')` | `rename DITTEST` (dir exists), within about 0.1 s |
| 20:50:11.891 | `***DiskUnmountApproval (…)` | – |
| 20:50:12.020–.043 | `DiskDescriptionChanged (DAVolumePath = '<null>')`, `DiskEjectApproval ('disk4')`, `DiskDisappeared` ×2 | `rename DITTEST` (dir gone) |

`-nobrowse` mounts still land in `/Volumes`, so `fs.watch` caught them. On macOS 15, FAT mounts also emit `FSTaskState`/`FSTaskPurpose = 'FSTaskCheck'` description changes (an fsck run by FSKit).

| Option | Pros | Cons |
| --- | --- | --- |
| `fs.watch('/Volumes')` | Free, instant (≈0.1 s), built into Node, covers network mounts too | Only says "a name changed". No device data. Misses volumes mounted outside `/Volumes`. Stale dirs and `Name 1` renames create noise. Media that is inserted but fails to mount (unformatted, NTFS without a driver, corrupt) produces **no** event. |
| Polling `diskutil list -plist [external]` | Authoritative. Shows disks that appeared but did not mount, so the app can say "card inserted but unreadable". Cheap: 30–70 ms. | Latency equals the interval. Needs a diff. |
| Long-running `diskutil activity` | Event-driven, includes appear/disappear and approvals | **"this output must never be parsed; programs should become Disk Arbitration clients instead"** **[docs, man diskutil]**. Human text format, may change, stdout buffering, one extra process. |
| Native DiskArbitration (`DARegisterDiskAppearedCallback`) | The proper API | Needs a native addon, which is ruled out. |

**Recommendation:**

1. Use `fs.watch('/Volumes')` as the trigger, debounced by 300–500 ms.
2. On a trigger, run `diskutil list -plist`, diff it against the previous snapshot, and run `diskutil info -plist` only for new identifiers.
3. Parse `mount` for network volumes.
4. Also run a **reconciliation poll every 3–5 s**. The cost is about 1–2% of one core.
5. Force a full rescan after wake. Detect wake as a `setInterval` time jump of more than 2× the interval, or via Electron `powerMonitor.on('resume')`.
6. Treat a volume as ready only when `MountPoint` is non-empty **and** `fs.promises.readdir(mountPoint)` succeeds.

---

## 3. Windows

### 3.1 Process model and PowerShell pitfalls

- Use **Windows PowerShell 5.1** (`powershell.exe`), which is always present. `pwsh` 7 is optional. Write scripts that work in both.
  - `Register-WmiEvent` only exists in 5.1; Microsoft recommends `Register-CimIndicationEvent` instead **[docs]**.
- Start-up cost is about 0.3–1 s per `powershell.exe` launch [unverified estimate]. Keep **one persistent agent**: `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command -`, which reads commands from stdin and writes one JSON object per line.
- Put `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)` first in every script. Otherwise labels such as `CARTÃO` arrive in the OEM code page.
- Wrap results so single items still serialize as arrays: `ConvertTo-Json -InputObject @($items) -Depth 6 -Compress`. Piping `@($x) | ConvertTo-Json` unrolls a one-element array into an object.
- **Enums:**
  - `Get-Disk`/`Get-PhysicalDisk`/`Get-Volume` *display* `BusType`, `MediaType` and `DriveType` as names. Whether `ConvertTo-Json` emits the name or the number depends on the Storage module's type data [unverified].
  - Read raw values with `$o.CimInstanceProperties['BusType'].Value`, or query the classes with `Get-CimInstance -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_Disk`.
  - The TS parser accepts `number | string` and normalizes through the tables below.
- `uint64` values that can exceed 2^53 (e.g. `TIME_CREATED`, in 100 ns units since 1601) must be emitted as **strings**.
- `MSFT_Volume.DriveLetter` is a `Char16`; `Win32_Volume.DriveLetter` is a string **with a colon** (`"E:"`); `Win32_LogicalDisk.DeviceID` is `"E:"`. Normalize all of them to `"E"`.
- `MSFT_Volume.Path` / `UniqueId` and `Win32_Volume.DeviceID` all have the form `\\?\Volume{GUID}\`. **This is the join key between Storage and Win32 classes.**

### 3.2 `Get-Volume` → `MSFT_Volume` **[docs]**

| Property | MOF type | TS type | Notes |
| --- | --- | --- | --- |
| `ObjectId` | String | `string` | Inherited from MSFT_StorageObject |
| `UniqueId` | String | `string` | `\\?\Volume{GUID}\`. **A per-machine mount-manager ID, not stored on the card.** Don't use it for card identity. |
| `Path` | String | `string` | `\\?\Volume{GUID}\` |
| `DriveLetter` | Char16 | `string \| null` | |
| `FileSystemLabel` | String | `string` | |
| `FileSystem` | String | `string` | `"NTFS"`, `"ReFS"`, `"FAT32"`, `"exFAT"`, `"FAT"`, `""` (raw) |
| `FileSystemType` | UInt16 | `number` | 0 Unknown, 2 UFS, 3 HFS, 4 FAT, 5 FAT16, 6 FAT32, 7 NTFS4, 8 NTFS5, 9 XFS, 10 AFS, 11 EXT2, 12 EXT3, 13 ReiserFS, 14 NTFS, 15 ReFS, 0x8000 CSVFS_NTFS, 0x8001 CSVFS_ReFS. **exFAT has no documented value.** Use the `FileSystem` string. |
| `DriveType` | UInt32 | `number` | 0 Unknown, 1 Invalid Root Path, **2 Removable**, **3 Fixed**, **4 Remote**, 5 CD-ROM, 6 RAM Disk |
| `HealthStatus` | UInt16 | `number` | 0 Healthy, 1 Scan Needed, 2 Spot Fix Needed, 3 Full Repair Needed |
| `Size` / `SizeRemaining` | UInt64 | `number` | bytes |
| `DedupMode` | UInt32 | `number` | Ignore |

Illustrative (not captured) output of `Get-Volume -DriveLetter E | Select-Object UniqueId,DriveLetter,FileSystemLabel,FileSystem,DriveType,Size,SizeRemaining | ConvertTo-Json`:

```json
{ "UniqueId": "\\\\?\\Volume{3f2504e0-4f89-11d3-9a0c-0305e82c3301}\\", "DriveLetter": "E",
  "FileSystemLabel": "EOS_DIGITAL", "FileSystem": "exFAT", "DriveType": 2,
  "Size": 127831113728, "SizeRemaining": 98114551808 }
```

### 3.3 `Get-CimInstance Win32_Volume` **[docs]**

| Property | MOF type | TS type | Notes |
| --- | --- | --- | --- |
| `DeviceID` | string | `string` | `\\?\Volume{GUID}\`. Joins to `MSFT_Volume.Path`. |
| **`SerialNumber`** | **uint32** | `number` | The filesystem volume serial (FAT `BS_VolID`, exFAT `VolumeSerialNumber`, low 32 bits for NTFS). Docs example: `A8C3D032`. JSON emits it as a decimal number. Format as `XXXX-XXXX` hex for display. |
| `Label` | string | `string \| null` | null when there is no label |
| `DriveLetter` | string | `string \| null` | `"E:"` |
| `Capacity` / `FreeSpace` | uint64 | `number` | bytes |
| `FileSystem` | string | `string` | |
| `DriveType` | uint32 | `number` | same values as above (2 Removable, 3 Local, 4 Network) |
| `BootVolume` / `SystemVolume` | boolean | `boolean` | Not in the archived class doc's property list [unverified]. Prefer `MSFT_Partition.IsBoot`/`IsSystem`. |
| `Name` | string | `string` | `E:\`, or `\\?\Volume{…}\` when there is no letter |

Illustrative: `Get-CimInstance Win32_Volume -Filter "DriveLetter='E:'" | Select DeviceID,SerialNumber,Label,Capacity,FreeSpace,DriveLetter,FileSystem,DriveType | ConvertTo-Json`:

```json
{ "DeviceID": "\\\\?\\Volume{3f2504e0-4f89-11d3-9a0c-0305e82c3301}\\", "SerialNumber": 1794286139,
  "Label": "EOS_DIGITAL", "Capacity": 127831113728, "FreeSpace": 98114551808,
  "DriveLetter": "E:", "FileSystem": "exFAT", "DriveType": 2 }
```

Here `1794286139` = `0x6AF2A23B`, so `macFatVolumeUuid(1794286139)` gives `A2AD48C0-E0A5-3920-94B6-A5C9CE380030` (the §1.5 vector).

### 3.4 `Get-CimInstance Win32_LogicalDisk` **[docs]**

| Property | MOF type | TS type | Notes |
| --- | --- | --- | --- |
| `DeviceID` | string | `string` | `"E:"` |
| `VolumeSerialNumber` | string | `string` | Docs example `"A8C3-D032"` (max 11 chars). In practice usually 8 hex digits with no dash [unverified]. Normalize with `parseInt(s.replace('-', ''), 16)`. |
| `DriveType` | uint32 | `number` | 0 Unknown, 1 No Root Directory, 2 Removable Disk, 3 Local Disk, **4 Network Drive**, 5 Compact Disc, 6 RAM Disk |
| `ProviderName` | string | `string \| null` | UNC path of a mapped network drive |
| `VolumeName`, `FileSystem` | string | `string` | |
| `Size`, `FreeSpace` | uint64 | `number` | |
| `MediaType` | uint32 | `number` | 11 = removable media other than floppy, 12 = fixed hard disk |

`Win32_LogicalDisk` only covers drives that have a letter. `Win32_Volume` adds the serial for letterless volumes. Use `Win32_Volume` as the primary source.

### 3.5 Volume → partition → disk → physical disk

**`Get-Partition` → `MSFT_Partition`** **[docs]**:

| Property | Type | Notes |
| --- | --- | --- |
| `DiskNumber` | UInt32 | = `MSFT_Disk.Number`. "may not necessarily remain the same across restarts". |
| `PartitionNumber` | UInt32 | |
| `DriveLetter` | Char16 | |
| `AccessPaths` | String[] | Drive letter, mounted folders **and** `\\?\Volume{GUID}\`. **This joins to the volume.** |
| `Offset`, `Size` | UInt64 | |
| `MbrType` | UInt16 | 1 FAT12, 4 FAT16, 5 Extended, 6 Huge, 7 IFS (NTFS/exFAT), 12 FAT32 |
| `GptType`, `Guid` | String | GPT only |
| `IsSystem`, `IsBoot`, `IsHidden`, `IsReadOnly`, `IsOffline`, `IsActive`, `IsShadowCopy`, `NoDefaultDriveLetter` | Boolean | |

**`Get-Disk` → `MSFT_Disk`** **[docs]**:

| Property | Type | Notes |
| --- | --- | --- |
| `Number` | UInt32 | |
| `BusType` | UInt16 | Table below |
| `FriendlyName`, `Model`, `Manufacturer`, `SerialNumber`, `FirmwareVersion` | String | Reader or bridge strings for USB devices |
| `UniqueId` / `UniqueIdFormat` | String / UInt16 | VPD 0x83 ID. Useful as a physical-disk identity for SSD/HDD; often a bridge ID for USB. |
| `Path` | String | Device interface path (`\\?\usbstor#disk&ven_…#{53f56307-…}`) |
| `Location` | String | PnP location. Docs: "For Hyper-V and VHD images, this property is NULL" (in practice it is sometimes the VHD path [unverified]). |
| `IsSystem`, `IsBoot`, `BootFromDisk`, `IsReadOnly`, `IsOffline` | Boolean | `IsSystem`/`IsBoot` → `internal` (system disk) |
| `Size`, `AllocatedSize`, `LargestFreeExtent` | UInt64 | |
| `LogicalSectorSize`, `PhysicalSectorSize`, `NumberOfPartitions`, `Signature` | UInt32 | |
| `PartitionStyle` | UInt16 | 0 Unknown/RAW, 1 MBR, 2 GPT |
| `OperationalStatus` | UInt16 | 2 OK, 0xD010 Online, 0xD011 Not Ready, **0xD012 No Media** (empty reader slot), 0xD013 Offline, 0xD014 Failed, … |
| `HealthStatus` | UInt16 | 0 Healthy, 1 Warning, 2 Unhealthy |
| `ProvisioningType` | UInt16 | 0 Unknown, 1 Thin, 2 Fixed |

**`BusType` (MSFT_Disk and MSFT_PhysicalDisk)** **[docs]**:

| # | Name | # | Name |
| --- | --- | --- | --- |
| 0 | Unknown | 9 | iSCSI |
| 1 | SCSI | 10 | SAS |
| 2 | ATAPI | 11 | SATA |
| 3 | ATA | **12** | **SD** |
| 4 | 1394 | 13 | MMC |
| 5 | SSA | 14 | Virtual (reserved) |
| 6 | Fibre Channel | **15** | **File Backed Virtual** (VHD/VHDX/ISO) |
| **7** | **USB** | 16 | Storage Spaces |
| 8 | RAID | **17** | **NVMe** |

**`Get-PhysicalDisk` → `MSFT_PhysicalDisk`** **[docs]**:

| Property | Type | Notes |
| --- | --- | --- |
| `DeviceId` | String | Equals `[string]MSFT_Disk.Number` for non-pooled disks |
| `FriendlyName`, `Model`, `SerialNumber`, `UniqueId` | String | |
| `MediaType` | UInt16 | **0 Unspecified, 3 HDD, 4 SSD, 5 SCM** |
| `BusType` | UInt16 | as above |
| `SpindleSpeed` | UInt32 | 0 for SSD and non-rotating; `0xFFFFFFFF` for rotating with unknown speed; otherwise RPM |
| `Size` | UInt64 | |
| `CanPool` / `CannotPoolReason` | Boolean / UInt16[] | reason 4 = Removable Media |
| `HealthStatus` | UInt16 | 0 Healthy, 1 Warning, 2 Unhealthy, 5 Unknown |

Illustrative JSON (not captured) for a USB SD reader holding a card:

```json
// Get-Disk -Number 3 | Select Number,BusType,FriendlyName,Model,IsSystem,IsBoot,Size,PartitionStyle,OperationalStatus | ConvertTo-Json
{ "Number": 3, "BusType": 7, "FriendlyName": "Generic- SD/MMC", "Model": "SD/MMC", "IsSystem": false, "IsBoot": false,
  "Size": 127865454592, "PartitionStyle": 1, "OperationalStatus": 53264 }
// Get-PhysicalDisk | Where DeviceId -eq '3' | Select DeviceId,FriendlyName,MediaType,BusType,SpindleSpeed | ConvertTo-Json
{ "DeviceId": "3", "FriendlyName": "Generic- SD/MMC", "MediaType": 0, "BusType": 7, "SpindleSpeed": 0 }
```

**Recommended agent query.** This is one call per scan, raw numbers only, and it works in 5.1 and 7:

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ns = 'root/Microsoft/Windows/Storage'
function Raw($o, $n) { $p = $o.CimInstanceProperties[$n]; if ($p) { $p.Value } else { $null } }
function Letter($c) { if ($null -eq $c) { return $null }; $i = [int][char]$c; if ($i -eq 0) { $null } else { [string][char]$c } }
$serials = @{}; Get-CimInstance Win32_Volume | ForEach-Object { $serials[$_.DeviceID] = $_.SerialNumber }
$out = [ordered]@{
  volumes = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Volume | ForEach-Object { [ordered]@{
      path = $_.Path; driveLetter = Letter $_.DriveLetter; label = $_.FileSystemLabel; fileSystem = $_.FileSystem
      driveType = [int](Raw $_ 'DriveType'); size = [uint64]$_.Size; sizeRemaining = [uint64]$_.SizeRemaining
      serialNumber = $serials[$_.Path] } })
  partitions = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Partition | ForEach-Object { [ordered]@{
      diskNumber = [int]$_.DiskNumber; partitionNumber = [int]$_.PartitionNumber; accessPaths = @($_.AccessPaths)
      offset = [uint64]$_.Offset; size = [uint64]$_.Size; mbrType = Raw $_ 'MbrType'; isSystem = $_.IsSystem; isBoot = $_.IsBoot } })
  disks = @(Get-CimInstance -Namespace $ns -ClassName MSFT_Disk | ForEach-Object { [ordered]@{
      number = [int]$_.Number; busType = [int](Raw $_ 'BusType'); friendlyName = $_.FriendlyName; model = $_.Model
      serialNumber = $_.SerialNumber; uniqueId = $_.UniqueId; isSystem = $_.IsSystem; isBoot = $_.IsBoot
      size = [uint64]$_.Size; partitionStyle = [int](Raw $_ 'PartitionStyle'); operationalStatus = @(Raw $_ 'OperationalStatus') } })
  physicalDisks = @(Get-CimInstance -Namespace $ns -ClassName MSFT_PhysicalDisk | ForEach-Object { [ordered]@{
      deviceId = $_.DeviceId; mediaType = [int](Raw $_ 'MediaType'); busType = [int](Raw $_ 'BusType')
      spindleSpeed = [int64](Raw $_ 'SpindleSpeed'); friendlyName = $_.FriendlyName } })
}
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $out -Depth 6 -Compress))
```

- Join keys:
  - `volume.path ∈ partition.accessPaths` → `partition.diskNumber == disk.number` → `disk.number == +physicalDisk.deviceId`.
  - The serial comes from `Win32_Volume.DeviceID == MSFT_Volume.Path`.
- `MSFT_PhysicalDisk` can be slow (seconds on some systems) [unverified]. Query it only when a new `disk.uniqueId` shows up, and cache the result.

### 3.6 VHD/VHDX/ISO volumes

- `MSFT_Disk.BusType = 15` ("File Backed Virtual") **[docs]**. Typical `FriendlyName` is `"Msft Virtual Disk"` [unverified].
- Use VHDs on the Windows CI runner as our stand-in for cards:
  - Create one with `diskpart` (`create vdisk file=… maximum=64 type=expandable`, `attach vdisk`, `create partition primary`, `format fs=exfat quick label=DITTEST`, `assign`), or with `New-VHD` where Hyper-V is available.
  - Classify `BusType 15` like macOS `Disk Image`: dev and test only.
  - Treat it as the same physical drive as the volume that holds the `.vhdx` file (`Get-DiskImage -DevicePath …` → `ImagePath`).

### 3.7 SD cards on Windows

- **Volume `DriveType = 2` (Removable)** is the most reliable "this is a card" bit. Card readers set the removable-media bit; USB SSDs and HDDs are `3` (Fixed) **[docs for values; behaviour unverified]**.
- `BusType`:
  - `7` USB for USB readers, including many laptop readers that sit on internal USB (Realtek RTS5xxx USB).
  - `12` SD (or `13` MMC) for readers on the inbox `sdbus`/`sdstor` stack.
  - Vendor PCIe reader drivers may report SCSI [unverified].
- `MediaType` from `Get-PhysicalDisk` is usually **0 Unspecified** for cards and for USB bridges, because readers don't report seek penalty or TRIM [unverified]. Never classify a card as SSD or HDD from `MediaType`.
- Empty slots of multi-slot readers show up as disks with `Size = 0` and `OperationalStatus` `No Media` (0xD012) [unverified]. Filter those out.
- `Win32_DiskDrive.MediaType` = `"Removable Media"` and `Capabilities` containing 7 ("Supports Removable Media") are extra signals. `Win32_DiskDrive.Index` = disk number, and `PNPDeviceID` is needed for eject (§3.9).

**Icon classification (Windows):**

1. `BusType 15` → `diskImage`.
2. `DriveType 4` or a UNC path → `network`.
3. `DriveType 2` or `BusType ∈ {12, 13}` → `sdCard`/`memoryCard`.
4. `disk.isSystem || disk.isBoot`, or (`BusType ∈ {3, 8, 10, 11, 17}` and not USB/1394) → `internal`. Laptop vs desktop comes from `Win32_SystemEnclosure.ChassisTypes` or the presence of `Win32_Battery`.
5. `MediaType 4` (SSD) or `SpindleSpeed 0` → `ssd`; `MediaType 3` (HDD) or `SpindleSpeed > 0` → `hdd`.
6. Otherwise → `externalUnknown`.

### 3.8 Mount and unmount events on Windows

**`Win32_VolumeChangeEvent`** **[docs]** (namespace `root\cimv2`, Vista or later):

- Fields: `DriveName: string` (e.g. `"E:"`), `EventType: uint16` (1 Configuration Changed, **2 Device Arrival**, **3 Device Removal**, 4 Docking), `TIME_CREATED: uint64`.
- Docs: it represents "the addition of a drive letter or mounted drive". **"Network drives are not currently supported."** Volumes without a letter may not fire [unverified].

Agent loop (works in PS 5.1 and 7). When Node dies, stdout breaks and `WriteLine` throws, so the agent exits on its own:

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Register-CimIndicationEvent -ClassName Win32_VolumeChangeEvent -SourceIdentifier dit.vol | Out-Null
while ($true) {
  $e = Wait-Event -SourceIdentifier dit.vol -Timeout 4
  if ($e) {
    $n = $e.SourceEventArgs.NewEvent
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject ([ordered]@{
      type = 'volumeChange'; eventType = [int]$n.EventType; driveName = $n.DriveName; timeCreated = [string]$n.TIME_CREATED })))
    Remove-Event -EventIdentifier $e.EventIdentifier
  } else { [Console]::Out.WriteLine('{"type":"tick"}') }   # parent reconciles on tick
  [Console]::Out.Flush()
}
```

| Option | Pros | Cons |
| --- | --- | --- |
| `Register-CimIndicationEvent Win32_VolumeChangeEvent` (long-running) | Event-driven, no native code, works in 5.1 and 7 | Letter-level only, no network drives. Arrival can fire before the filesystem is ready. Duplicates and `EventType 1` noise. WMI service hiccups. |
| `Register-WmiEvent` | Same | **Windows PowerShell 5.1 only.** Docs point to the CIM cmdlet. |
| Polling (`Get-CimInstance MSFT_Volume`/`Win32_Volume`) inside the agent | Authoritative, catches everything | Costs about 100–300 ms per poll inside a warm agent [unverified]. **Never spawn a fresh `powershell.exe` per poll** (about 0.5 s each). |
| Node-only polling of `A:\`–`Z:\` with `fs.promises.stat` | No PowerShell | Disconnected network letters can hang for seconds. Gives no device info. Use only as a trigger. |

**Recommendation:** run the CIM event plus a reconciliation scan on every `tick` (4–5 s) in the same agent, debounce in Node, and rescan after resume.

### 3.9 Safe eject on Windows

Before ejecting: close every handle the app owns, `fsync` the files (already part of the spec), then flush the volume with `Write-VolumeCache -DriveLetter E` (`MSFT_Volume.Flush`: "Flushes the cached data in the volume's file system to disk" **[docs]**).

| Method | Safe? | Reliable feedback? | Verdict |
| --- | --- | --- | --- |
| **`CM_Request_Device_EjectW(devInst, &veto, vetoName, MAX_PATH, 0)`** via P/Invoke (`Add-Type`) or `koffi` | **Yes.** PnP refuses (vetoes) instead of forcing when handles are open. | **Yes.** Returns `CR_SUCCESS` or an error, plus a `PNP_VETO_TYPE` (3 WindowsApp, 4 WindowsService, **5 OutstandingOpen**, 6 Device, …) and a veto string (module, service or device path). If `pszVetoName` is non-NULL, Windows shows **no** UI. | **Recommended** |
| Media-eject IOCTLs on `\\.\E:`: `FSCTL_LOCK_VOLUME` → `FSCTL_DISMOUNT_VOLUME` → `IOCTL_STORAGE_MEDIA_REMOVAL(false)` → `IOCTL_STORAGE_EJECT_MEDIA` | Yes: the lock fails while other handles are open | Yes: each IOCTL returns a result | Good for a **card in a multi-slot reader**. It ejects only that media and leaves the reader and other slots alone [unverified that this works for non-admin users on FAT/exFAT]. |
| Shell: `(New-Object -ComObject Shell.Application).Namespace(17).ParseName('E:\').InvokeVerb('Eject')` | Yes (same as Explorer) | **No.** Asynchronous, returns nothing, may pop up Explorer's "device in use" UI, and verb names may be localized. | Fallback only. Confirm by polling until the volume disappears. |
| `mountvol E:\ /p` | **No.** Docs: "If other processes are using the volume, mountvol closes any open handles before dismounting". It also removes the mount point and leaves the volume offline. Needs admin. | n/a | **Never use** |

Steps for `CM_Request_Device_Eject`:

1. Find the disk number (`MSFT_Partition.DiskNumber`).
2. Look up `Win32_DiskDrive` where `Index = <n>` and read its `PNPDeviceID` (e.g. `USBSTOR\DISK&VEN_…\…`).
3. Call `CM_Locate_DevNodeW(out dev, pnpId, 0)`, then `CM_Get_Parent(out parent, dev, 0)`. The parent is the USB device; this is what "Safely Remove Hardware" ejects.
4. Call `CM_Request_Device_EjectW(parent, out veto, sb, 260, 0)`.
5. Retry up to 3× with about 500 ms between tries, because vetoes can be transient.
6. If it still fails, report `veto` and `sb` to the user ("Ejection blocked by <process>").

Caveats:

- Ejecting the parent of a **multi-slot USB reader** removes the whole reader, including the other cards. Prefer the media-eject IOCTLs for cards when other slots are in use.
- Docs: when the device is not a dock and the caller is non-interactive (a service), the caller needs `SeLoadDriverPrivilege`. Our agent runs in the user's interactive session, so this does not apply. It *would* apply if DIT Ingest were ever run as a Windows service.

```csharp
// Add-Type -TypeDefinition @' ... '@  (Windows PowerShell 5.1 compiles this with the in-box csc; blocked under Constrained Language Mode/WDAC)
using System; using System.Runtime.InteropServices; using System.Text;
public static class DitEject {
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] public static extern int CM_Locate_DevNodeW(out uint dn, string id, uint flags);
  [DllImport("cfgmgr32.dll")] public static extern int CM_Get_Parent(out uint parent, uint dn, uint flags);
  [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] public static extern int CM_Request_Device_EjectW(uint dn, out int vetoType, StringBuilder vetoName, uint nameLen, uint flags);
}
```

---

## 4. Sleep prevention

### 4.1 macOS: `caffeinate` **[docs + verified]**

- `-i` prevents idle system sleep. `-s` prevents system sleep, but only on AC power. `-m` prevents disk idle sleep. `-d` keeps the display on. `-u` declares the user active. `-t` sets a timeout. `-w pid` waits for that pid to exit and then releases the assertion.
- **Verified:** we ran `caffeinate -i -m -w <pid of a node process>`. `pmset -g assertions` showed `PreventUserIdleSystemSleep` and `PreventDiskIdle` held by `caffeinate`, with "asserting on behalf of Process ID <pid>". Within 0.5 s of the Node process exiting, caffeinate had exited and both assertions were gone.
- Recommendation: when the first job starts, spawn `caffeinate -i -m -w ${process.pid}`, detached from stdio. Send `SIGTERM` when the last job ends. A Node crash releases it automatically.
- Lid close on battery still sleeps the Mac (and so does an explicit user Sleep). The spec's "resume after wake" path is required anyway.
- `-s` additionally helps on AC power.

### 4.2 Windows: `SetThreadExecutionState` **[docs]**

- Flags: `ES_CONTINUOUS` = `0x80000000`, `ES_SYSTEM_REQUIRED` = `0x00000001`, `ES_DISPLAY_REQUIRED` = `0x00000002`, `ES_AWAYMODE_REQUIRED` = `0x00000040` (media centers only; don't use it). `ES_USER_PRESENT` is unsupported.
- Returns the previous state, or `NULL` (0) on failure.
- With `ES_CONTINUOUS`, the state lasts "until the next call that uses ES_CONTINUOUS". Without it, the call only resets the idle timer once. To clear, call `SetThreadExecutionState(ES_CONTINUOUS)`.
- Docs: it "cannot be used to prevent the user from putting the computer to sleep" (lid close, power button).
- **Per-thread caveat:** the request belongs to the *calling thread*. It ends when that thread calls again or exits, and process exit cleans it up. So:
  - **PowerShell holder process.** Make the call and the blocking wait in **one script** so they run on the same pipeline thread. Don't issue them as separate commands to a REPL that might run each on a new thread. Keep this holder separate from the drive agent, so a long query can't interfere.

    ```powershell
    $k = Add-Type -Name P -Namespace Dit -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
    if ($k::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }   # ES_CONTINUOUS|ES_SYSTEM_REQUIRED (decimal: 0x80000001 overflows [int] in PS 5.1)
    [Console]::Out.WriteLine('held'); [Console]::Out.Flush()
    [void][Console]::In.ReadLine()                                          # blocks on THIS thread until parent writes a line or dies
    [void]$k::SetThreadExecutionState([uint32]2147483648)                   # ES_CONTINUOUS = release
    ```

  - **`koffi` (FFI, prebuilt binaries, no node-gyp):**

    ```ts
    import koffi from 'koffi';
    const STES = koffi.load('kernel32.dll').func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32']);
    STES(0x80000001);   // call SYNCHRONOUSLY on Node's main thread; koffi's .async() runs on a pool thread → state lost
    // … job ends:
    STES(0x80000000);
    ```

  - If the shell is Electron, `powerSaveBlocker.start('prevent-app-suspension')` is the built-in cross-platform equivalent.
- Verify with `powercfg /requests`, which needs an elevated prompt.

---

## 5. "Same physical drive" and cloud-sync folders

### 5.1 Same physical drive

Spec rule: two copies on the same physical drive are "not a backup" and don't count as the second copy. Implement `physicalDiskSet(path): Promise<Set<string>>` and warn when the sets of two destinations intersect, **or** when either set is unknown (be conservative).

**macOS:**

1. `fs.stat(path).dev` → match against `/dev/disk*` `rdev` → `diskNsM` **[verified]**.
2. `diskutil info -plist diskNsM` → `ParentWholeDisk`.
3. If that whole disk has `APFSPhysicalStores`, map each store → its `ParentWholeDisk` (e.g. `disk3s5` → `disk3` → `disk0s2` → `disk0`).
4. If it is a `Disk Image`, recurse on `hdiutil info` → `image-path`.
5. If there is no `/dev` match, the path is network: key it as `net:<server>/<share>` from `mount`.
6. Same `st_dev` means the same volume, which is obviously the same drive.

**Windows:**

1. `Get-Volume -FilePath 'D:\Footage'` **[docs: ByFilePath parameter set]** → `Path`.
2. `MSFT_Partition` whose `AccessPaths` contain that path → `DiskNumber`.
3. `MSFT_Disk` by `Number`.
4. For Storage Spaces (`BusType 16`), expand via `Get-PhysicalDisk -VirtualDisk (Get-VirtualDisk …)`.
5. For a VHD (`BusType 15`), recurse to the volume that holds the image file.
6. For UNC paths, key as `net:\\server\share`. Two shares on the same server count as "possibly the same physical".
7. The comparison key is `disk.UniqueId`, or `disk.Number` within one scan. Numbers can change across reboots.

### 5.2 Cloud-sync folders

Always `fs.realpath` the destination first (symlinks), then do a case-insensitive prefix match. Both APFS (default) and NTFS are case-insensitive. Normalize to NFC on macOS.

| Provider | macOS | Windows |
| --- | --- | --- |
| iCloud Drive | `~/Library/Mobile Documents/` (`com~apple~CloudDocs` is the user-visible root) **[verified path exists]**. With "Desktop & Documents" sync, `~/Desktop` and `~/Documents` also sync (here they were *not* inside CloudDocs **[verified]**). | `%USERPROFILE%\iCloudDrive` (Cloud Files sync root) |
| File Provider (Google Drive, Dropbox, OneDrive, Box on macOS 12.3+) | **`~/Library/CloudStorage/<Provider>-<account>`**, e.g. `GoogleDrive-…`, `Dropbox`, `OneDrive-Personal`, `Box-Box` **[verified: `GoogleDrive-*` folders present here]** | — |
| Google Drive (legacy/other) | `/Volumes/GoogleDrive` (old FUSE `dfsfuse_DFS`), `~/Google Drive` | Virtual drive letter (default `G:`) [unverified FS reported]. Mirror folders under the user profile. |
| Dropbox | `~/Dropbox` (legacy); `~/.dropbox/info.json` lists `personal.path`/`business.path` | `%LOCALAPPDATA%\Dropbox\info.json` or `%APPDATA%\Dropbox\info.json` |
| OneDrive | `~/Library/CloudStorage/OneDrive-*`, legacy `~/OneDrive*` | env `OneDrive`, `OneDriveConsumer`, `OneDriveCommercial`; `HKCU\Software\Microsoft\OneDrive\Accounts\*\UserFolder` |
| **Generic (Windows)** | — | **`HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\*\UserSyncRoots`** (value name = user SID, data = path) lists every Cloud Files API sync root: OneDrive, Dropbox, iCloud, Box, … Also, any file with `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` (0x400000), `RECALL_ON_OPEN` (0x40000), `PINNED` (0x80000) or `UNPINNED` (0x100000) is a placeholder. [unverified on a live system] |

All of these are read-only lookups (environment variables, a registry read, path checks).

---

## 6. Network volumes

**macOS:** see §1.7. Parse `mount`: `smbfs`/`afpfs`/`nfs`/`webdav`/`ftp`, or no `local` flag → network. Shares mount under `/Volumes/<share>`, so the `/Volumes` watcher sees them too.

**Windows:**

- A path starting with `\\` (but not `\\?\` or `\\.\`), or with `\\?\UNC\`, is network.
- Mapped letters: `Win32_LogicalDisk` with `DriveType = 4` and `ProviderName` = UNC **[docs]**, or `[System.IO.DriveInfo]::new('Z:\').DriveType -eq 'Network'`. `MSFT_Volume.DriveType = 4` ("Remote") exists, but `Get-Volume` enumerates local volumes, so don't rely on it for shares.
- Mapped drives belong to a logon session. An **elevated** process doesn't see the user's non-elevated mappings, so keep the agent non-elevated.
- `Win32_VolumeChangeEvent` does not fire for network drives **[docs]**. Detect them on reconciliation scans or when the user selects a destination.
- Spec: network destinations are allowed with a warning, and the SQLite registry never lives on the network.

---

## 7. Parser types (TypeScript)

```ts
// ---------- macOS ----------
export interface MacListPartition {
  DeviceIdentifier: string; Content: string; Size: number;
  DiskUUID?: string; VolumeName?: string; VolumeUUID?: string; MountPoint?: string;
}
export interface MacListApfsVolume extends MacListPartition {
  CapacityInUse: number; OSInternal: boolean;
  MountedSnapshots: { SnapshotBSD: string; SnapshotMountPoint?: string; SnapshotName: string; SnapshotUUID: string; Sealed?: string }[];
}
export interface MacListWholeDisk {
  DeviceIdentifier: string; Content: string; Size: number; OSInternal: boolean;
  Partitions: MacListPartition[];
  APFSPhysicalStores?: { DeviceIdentifier: string }[];
  APFSVolumes?: MacListApfsVolume[];
}
export interface MacDiskutilList {
  AllDisks: string[]; WholeDisks: string[]; VolumesFromDisks: string[];
  AllDisksAndPartitions: MacListWholeDisk[];
}
export type MacBusProtocol =
  | 'Apple Fabric' | 'Disk Image' | 'USB' | 'Secure Digital' | 'PCI-Express' | 'PCI' | 'SATA' | 'Thunderbolt' | 'FireWire' | 'SAS'
  | (string & {});                                    // open-ended
export interface MacDiskInfo {
  DeviceIdentifier: string; DeviceNode: string; ParentWholeDisk: string; WholeDisk: boolean;
  VolumeName: string; VolumeUUID?: string; DiskUUID?: string;
  FilesystemType?: string; FilesystemName?: string; FilesystemUserVisibleName?: string;
  Content: string;
  Size: number; TotalSize: number; VolumeSize: number; IOKitSize: number; FreeSpace: number;
  APFSContainerFree?: number; APFSContainerSize?: number; APFSContainerReference?: string;
  APFSPhysicalStores?: { APFSPhysicalStore: string }[]; CapacityInUse?: number;
  MountPoint: string;                                 // "" when unmounted
  Removable: boolean; RemovableMedia: boolean; RemovableMediaOrExternalDevice: boolean;
  Ejectable: boolean; EjectableOnly?: boolean; Internal: boolean;
  SolidState?: boolean;                               // absent = unknown
  BusProtocol: MacBusProtocol;
  Writable: boolean; WritableMedia?: boolean; WritableVolume: boolean;
  MediaName: string; IORegistryEntryName: string; DeviceTreePath?: string;
  VirtualOrPhysical?: 'Physical' | 'Virtual' | 'Unknown';
  DeviceBlockSize: number; VolumeAllocationBlockSize?: number;
  SMARTStatus: string; OSInternalMedia: boolean;
  PartitionMapPartition: boolean; PartitionMapPartitionOffset?: number;
  Encryption?: boolean; FileVault?: boolean; Locked?: boolean;
}
export interface MacMountEntry { device: string; mountPoint: string; fsType: string; flags: string[]; local: boolean }

// ---------- Windows (agent output; enums are raw numbers, but accept strings defensively) ----------
type CimEnum = number | string;
export interface WinVolume {                          // MSFT_Volume + Win32_Volume.SerialNumber
  path: string; driveLetter: string | null; label: string | null; fileSystem: string;
  driveType: CimEnum;                                 // 0..6 (2 Removable, 3 Fixed, 4 Remote)
  size: number; sizeRemaining: number;
  serialNumber: number | null;                        // uint32 from Win32_Volume
}
export interface WinPartition {
  diskNumber: number; partitionNumber: number; accessPaths: string[];
  offset: number; size: number; mbrType: number | null; isSystem: boolean; isBoot: boolean;
}
export interface WinDisk {
  number: number; busType: CimEnum; friendlyName: string; model: string | null; serialNumber: string | null;
  uniqueId: string | null; isSystem: boolean; isBoot: boolean; size: number;
  partitionStyle: CimEnum; operationalStatus: CimEnum[];
}
export interface WinPhysicalDisk { deviceId: string; mediaType: CimEnum; busType: CimEnum; spindleSpeed: number; friendlyName: string }
export interface WinLogicalDisk { DeviceID: string; VolumeSerialNumber: string | null; DriveType: number; ProviderName: string | null; VolumeName: string | null; FileSystem: string | null; Size: number | null; FreeSpace: number | null }
export interface WinVolumeChangeEvent { type: 'volumeChange'; eventType: 1 | 2 | 3 | 4; driveName: string; timeCreated: string }

// ---------- Normalized ----------
export type DriveKind = 'sdCard' | 'memoryCard' | 'ssd' | 'hdd' | 'internal' | 'externalUnknown' | 'diskImage' | 'network';
export interface DetectedVolume {
  platform: 'darwin' | 'win32';
  osVolumeId: string;            // mac: DeviceIdentifier (ephemeral); win: \\?\Volume{GUID}\ (per-machine)
  mountPath: string;             // /Volumes/X or E:\
  label: string; fileSystem: string;
  fsSerialUuid?: string;         // macOS-style UUID v3 for FAT/exFAT (§1.5); VolumeUUID for APFS/HFS/NTFS-on-mac
  winSerial?: number;            // raw uint32 when known (Windows)
  partitionSize: number; mediaSize: number; freeBytes: number;   // freeBytes from fs.statfs
  physicalDiskKeys: string[];    // for "same physical drive" (§5.1)
  kind: DriveKind; removableMedia: boolean; internal: boolean; readOnly: boolean;
  busProtocol: string;           // mac BusProtocol or Windows BusType name
}
```

---

## 8. What to verify next

1. **Windows CI (`windows-latest`):**
   - Run the §3.5 agent script and the `Win32_VolumeChangeEvent` loop against an attached exFAT and FAT32 VHD.
   - Capture JSON fixtures: `BusType 15`, the `SerialNumber` value, and whether `ConvertTo-Json` of `Get-Disk` emits names or numbers.
   - Check that `macFatVolumeUuid(SerialNumber)` equals the macOS `VolumeUUID` of the same image file. The VHD's raw contents can be copied to macOS in a test, or the boot sector parsed in CI.
   - Test whether a non-admin can read `\\.\E:` sector 0.
   - Run the eject paths (`CM_Request_Device_EjectW` on a VHD should return a veto or an illegal-request result, never force anything).
   - Run the SetThreadExecutionState holder and check `powercfg /requests`.
2. **Real hardware (manual):**
   - Mac SD slot, USB SD reader, USB SSD, USB HDD and a CFexpress reader. Capture `diskutil info -plist` for the whole disk and the volume as fixtures.
   - The same set on a Windows laptop with a built-in reader.
   - Confirm the `RemovableMedia`, `SolidState` and `BusProtocol` values and empty-slot behaviour.
3. **Network:** capture a real `mount` line for `smbfs` on the Mac, and a `Win32_LogicalDisk` row for a mapped drive.
4. **Cloud:** check the SyncRootManager registry layout on a Windows machine with OneDrive installed.

---

## Sources

Apple (local man pages on macOS 15.7.4; also at the URLs):

- `man diskutil`: list/info/activity/eject/DEVICES. https://keith.github.io/xcode-man-pages/diskutil.8.html
- `man caffeinate`: https://keith.github.io/xcode-man-pages/caffeinate.8.html
- `man hdiutil`: https://keith.github.io/xcode-man-pages/hdiutil.1.html

Microsoft Learn:

- MSFT_Volume: https://learn.microsoft.com/en-us/windows-hardware/drivers/storage/msft-volume
- MSFT_Disk: https://learn.microsoft.com/en-us/windows-hardware/drivers/storage/msft-disk
- MSFT_Partition: https://learn.microsoft.com/en-us/windows-hardware/drivers/storage/msft-partition
- MSFT_PhysicalDisk: https://learn.microsoft.com/en-us/windows-hardware/drivers/storage/msft-physicaldisk
- Win32_Volume: https://learn.microsoft.com/en-us/previous-versions/windows/desktop/legacy/aa394515(v=vs.85)
- Win32_LogicalDisk: https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-logicaldisk
- Win32_VolumeChangeEvent: https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-volumechangeevent
- Get-Volume (incl. `-FilePath`): https://learn.microsoft.com/en-us/powershell/module/storage/get-volume
- Register-CimIndicationEvent: https://learn.microsoft.com/en-us/powershell/module/cimcmdlets/register-cimindicationevent
- Register-WmiEvent (5.1): https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/register-wmievent?view=powershell-5.1
- SetThreadExecutionState: https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate
- CM_Request_Device_EjectW: https://learn.microsoft.com/en-us/windows/win32/api/cfgmgr32/nf-cfgmgr32-cm_request_device_ejectw
- PNP_VETO_TYPE: https://learn.microsoft.com/en-us/windows/win32/api/cfg/ne-cfg-pnp_veto_type
- mountvol: https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/mountvol
- IOCTL_STORAGE_EJECT_MEDIA: https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-ioctl_storage_eject_media
- FSCTL_LOCK_VOLUME: https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-fsctl_lock_volume
- FolderItem.InvokeVerb: https://learn.microsoft.com/en-us/windows/win32/shell/folderitem-invokeverb

Other:

- Built-in SD reader `diskutil` output (forum, macOS 10.15): https://forums.macg.co/threads/carte-sd-impossible-a-lire.1336001/
- Detecting SD cards on macOS via the Protocol field (forum): https://forum.xojo.com/52265-detecting-sd-memory-cards
- koffi FFI: https://koffi.dev/
