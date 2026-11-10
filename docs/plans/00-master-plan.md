# DIT Ingest — Master Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Each phase has its own detailed file `docs/plans/phase-NN-*.md`; every task there inherits the **Global Constraints** below. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A local, data-integrity-critical offload tool (Node/TS server + React UI + CLI + Claude skill) that copies camera cards to SSD/HDD with xxh128-verified copies, organizes them by project/day in the shooting location's time zone, keeps a registry of cards/drives/files, syncs replicas and produces DIT reports — on macOS and Windows.

**Architecture:** One engine process (`@dit/server`) owns all state and I/O; the React UI (`@dit/web`) and the CLI (`@dit/cli`) are thin clients over a token-protected localhost HTTP + WebSocket API. OS-specific code lives behind `PlatformProvider` / `IoProvider` interfaces; the copy engine is a transactional per-file pipeline (`.part` → hash-verified → atomic no-replace rename → batched durable commit) driven by frozen, hash-identified plans.

**Tech Stack:** Node 24 (ESM) · TypeScript strict · pnpm workspaces · better-sqlite3 · exiftool-vendored · xxhash-addon (native XXH3-128) · koffi FFI for OS calls · Fastify + ws · commander · zod · pino · temporal-polyfill · React 18 + Vite + SVG · vitest · eslint 9 flat + typescript-eslint. Exact packages/versions: see `docs/research/libraries.md` (authoritative once written) and §4.

**Source of truth for behavior:** `docs/spec/dit-ingest-spec.md` (Romanian). Every behavior it describes is a requirement. On behavior the spec wins; on process this plan wins. Judgment calls go to `docs/decisions.md`.

---

## 1. Global Constraints (bind every task)

**Safety (non-negotiable)**
- G1. The app never writes, renames, deletes, formats or creates anything on a source (card or folder source) — not even an identification file. All source access goes through `SourceReader`, which opens files read-only. Any write API (`IoProvider` write/rename/unlink/mkdir, `drive.json` writer, registry writer, quarantine) calls `assertNotSourcePath(path)` first and throws `SOURCE_WRITE_FORBIDDEN`.
- G2. Nothing is overwritten at a destination. Final rename is atomic **and no-replace** (`renamex_np(RENAME_EXCL)` on macOS, `MoveFileExW` without `MOVEFILE_REPLACE_EXISTING` + `MOVEFILE_WRITE_THROUGH` on Windows). A name collision gets suffix `_1`, `_2`, … and is reported as a conflict.
- G3. Nothing is deleted automatically. Every deletion is user-approved and goes through quarantine (`_DIT/Quarantine`, retention 30 days). The only files the app deletes on its own are its own unverified temp files matching exactly `~dit-<uuid>.part` (macOS: `.~dit-<uuid>.part`) inside folders it manages.
- G4. A file gets its final name only after verification (source xxh128 == destination xxh128 from an independent re-read). Until then it is a `.part`.
- G5. The registry never states `Verified` before verification; the registry write is a transaction made after the final rename and after the batch's durable flush.
- G6. Full accounting: every file on a card ends in exactly one of copied / already-present / duplicate / excluded(reason) / failed / unreadable; the sum must equal the card total or the report is red.
- G7. "Safe to format" only when every media file of the card is `Verified` on ≥ 2 (config `requiredCopies`, default 2) **distinct physical drives**.
- G8. The engine runs in UTC internally; never depends on the laptop time zone; identifies drives by ID, never by path or drive letter.
- G9. Everything is resumable: any interruption leaves a consistent state; jobs continue where they stopped (current file restarts from zero in v1).
- G10. An approved plan is frozen (id + sha256 hash). If the card or destination changed between plan and execution, the plan expires and is recomputed.
- G11. **Development safety:** tests and tools never touch a real removable card or the user's existing drives. Tests use temp directories and disk images created by the test helpers only. Any test that ejects/unmounts/formats must first verify via `diskutil info -plist` (macOS) / `Get-Disk` (Windows) that the device is a disk image created by the test run (`BusProtocol == "Disk Image"` / `BusType == "File Backed Virtual"` and image path inside the test temp root); otherwise it throws.
- G12. `fixtures/samples/` (real camera files) is read-only input: never modified, moved or written to; ExifTool is used read-only on it.

**Exact values (from spec)**
- Hash: xxh128 (canonical big-endian lowercase hex, 32 chars). MD5 optional (config `alsoMd5`, default off).
- Copy blocks 8–16 MiB (default 8 MiB), several blocks in flight (default 4), memory cap: total process RSS < 512 MiB.
- Read errors: 3 retries with increasing pause (250 ms, 1 s, 4 s), then smaller blocks (1 MiB, then 64 KiB); persistent failure → `Unreadable`.
- Verify mismatch: delete the `.part`, retry the file at most 2 times; then `Failed` + alert; destination suspended after 3 consecutive file failures on it.
- Durable batch: directory flush + (macOS) `F_FULLFSYNC` + one registry transaction every 50 files or 2 seconds, whichever first.
- Progress to UI: max 10 updates/second.
- Small files: < 8 MiB copied 2–4 in parallel (default 3); large files sequential.
- Space margin per destination: bytes of new files + max(2 % of needed, 2 GiB).
- Performance: copy phase ≥ 95 % of native copy (cp/Finder, robocopy) for large files, ≥ 90 % for small files; time to "verified on SSD" ≤ native copy + 10 %; < 1 CPU core at card speeds; RSS < 512 MiB.
- Day cutoff 04:00 (config); pre-start footage → `Day 00 - <DD.MM.YYYY>` (see D5); Audio category only if audio files exist; proxies (Sony `SUB/…S03.MP4`, GoPro `.LRV`, DJI `.LRF`) skipped and counted; JPEG copied even when the RAW pair exists; quarantine retention 30 days; recommended FS exFAT; required copies 2.
- Path length warning above 240 characters (Windows full path).
- Registry backups: keep the last 10 versions.
- Health-check reminder: every 90 days (config, allowed 90–180).
- File statuses: `Pending, Copying, Verifying, Verified, Mismatch, Failed, Unreadable, Duplicate, Excluded`.
- Card recognition outcomes: `same-unchanged | same-new-files | same-deleted-files | reformatted | unknown`.
- Replica statuses: `in-sync | behind | divergent | missing`.

**Naming & layout**
- Trip template: `Trip - {Location} - {Month YYYY}/{Photos|Videos|Audio}/Day {NN} - {DD.MM.YYYY}/`. Built-ins also `Event - {Name} - {Month YYYY}` and `Project - {Name} - {Month YYYY}`. Month names in English regardless of locale; dates European `DD.MM.YYYY`. Two-month trips default to the start month; editable label (e.g. `October–November 2026`).
- Category folders exist only for media types present; if the project holds a single type and its name already ends with that type's word (e.g. "Photos"), skip that level.
- File rename (UI toggle, default on): `{YYYYMMDD}_{HHMMSS}_{Camera}_{OriginalName}.{ext}` with time = actual capture time in the project's local zone (not cutoff-shifted). Existing prefix is detected and not re-added. Sidecars get the same prefix as their primary. Original name always kept in the registry.
- Project folder contains `_DIT/` (project.json with project UUID, Reports/, journal copies, Versions/) and `ascmhl/`. Drive root contains `_DIT/` (drive.json, registry.sqlite, registry-backups/, Quarantine/, Salvage/, .lock).
- Unicode NFC everywhere (write, registry, comparisons); case-insensitive comparisons; original case preserved. Windows-forbidden chars `: ? * " < > |` and `\`/`/` inside names, trailing dot/space, reserved names (CON, PRN, AUX, NUL, COM1–COM9, LPT1–LPT9) are sanitized, visibly in preview.

**Code rules**
- TypeScript `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, ESM only. No `any` (lint error). No JS/WASM hashing on the hot path.
- Code, comments, UI copy in English. No speculative abstractions; no features outside the spec + prompt.
- Every task ships focused unit tests (vitest) and leaves `pnpm build && pnpm typecheck && pnpm lint && pnpm test` green (D6).
- OS-specific code only under `packages/server/src/platform/{darwin,win32}`; everything else is OS-agnostic and uses `path.posix`-style relative paths in storage.
- All time values stored as UTC ISO-8601 strings or epoch ms; local times are derived for display/naming only.
- Errors are typed: `DitError` with a stable `code` (UPPER_SNAKE) and structured `details`.
- Commit after each task with a conventional message ending in the attribution line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

---

## 2. Repository layout

```
package.json                 # workspace root scripts: build, typecheck, lint, test, test:gate-a, test:gate-b, bench
pnpm-workspace.yaml
tsconfig.base.json           # strict settings shared by all packages
eslint.config.js
vitest.workspace.ts
.github/workflows/ci.yml     # matrix: windows-latest (every push), macos-latest (tags + manual)
packages/
  shared/                    # @dit/shared — domain types, zod API schemas, pure utils (NFC, case-fold, units)
    src/domain/*.ts
    src/api/*.ts
  server/                    # @dit/server — engine + HTTP/WS API (single process, source of truth)
    src/config/  log/  errors/  lock/  preflight/
    src/platform/            # PlatformProvider + IoProvider impls; ffi/ (koffi), darwin/, win32/
    src/hash/                # xxh128 streaming wrapper + hash worker
    src/devices/             # detection, classification, identity (cards, drive.json), watcher, eject, sleep
    src/scan/                # read-only scanner, classifier, grouping
    src/metadata/            # exiftool wrapper, camera table, thumbnails
    src/time/                # time model (pure)
    src/registry/            # per-drive SQLite, global catalog, migrations, backups
    src/naming/              # templates, sanitization, file names
    src/planner/             # matching/dedupe, plan build, preflight, freeze/revalidate
    src/engine/              # copy pipeline, verify queue, journal, recovery, scheduler, jobs
    src/mhl/                 # ASC MHL v2 writer/reader
    src/verify/              # cold verify, paranoid/strict, scrub, repair proposals
    src/sync/                # three-way sync, quarantine, versions, migration, replicas, re-plan
    src/reports/             # session report model, HTML/JSON/PDF, narrative
    src/notify/
    src/api/                 # fastify routes, ws hub, auth
    src/main.ts              # server entry
  cli/                       # @dit/cli — `dit` binary (HTTP client, JSON output)
  web/                       # @dit/web — React UI (Vite)
skill/dit-ingest/SKILL.md
scripts/start-mac.command, scripts/start-win.cmd, scripts/start-win.ps1
tests/
  helpers/                   # disk images (guarded), card builder, synthetic media, invariants, fault IO
  gate-a/                    # functional suites (phase 5 gate)
  gate-b/                    # e2e, UI, benchmark (phase 10 gate)
fixtures/synthetic/          # committed small synthetic media/templates
fixtures/samples/            # real samples, gitignored, read-only
docs/research/  docs/plans/  docs/progress.json  docs/decisions.md
```

---

## 3. Shared domain contracts (`packages/shared/src/domain/`)

These are created verbatim in Task 1.1 and extended (never silently changed) by each phase's Task N.0. A change to an existing type needs a decisions.md entry.

```ts
// ids.ts — branded ids (UUID v4 strings unless noted)
export type Brand<T, B extends string> = T & { readonly __brand: B };
export type CardId = Brand<string, 'CardId'>;
export type DriveId = Brand<string, 'DriveId'>;          // from _DIT/drive.json
export type ProjectId = Brand<string, 'ProjectId'>;      // from _DIT/project.json
export type SessionId = Brand<string, 'SessionId'>;
export type PlanId = Brand<string, 'PlanId'>;
export type JobId = Brand<string, 'JobId'>;
export type FileHash = Brand<string, 'FileHash'>;        // xxh128, 32 lowercase hex chars
export type IsoUtc = Brand<string, 'IsoUtc'>;            // e.g. 2026-11-02T22:30:12.000Z

// status.ts
export const FILE_STATUSES = ['Pending','Copying','Verifying','Verified','Mismatch','Failed','Unreadable','Duplicate','Excluded'] as const;
export type FileStatus = typeof FILE_STATUSES[number];
export type CardHealth = 'safe-to-format' | 'single-copy' | 'errors' | 'incomplete';
export type CardRecognition = 'same-unchanged' | 'same-new-files' | 'same-deleted-files' | 'reformatted' | 'unknown';
export type ReplicaStatus = 'in-sync' | 'behind' | 'divergent' | 'missing';
export type JobState = 'pending' | 'running' | 'paused' | 'interrupted' | 'completed' | 'failed' | 'cancelled';

// device.ts
export type DeviceKind = 'sd-card' | 'ssd' | 'hdd' | 'internal-laptop' | 'internal-desktop' | 'network' | 'disk-image' | 'unknown';
export type FsType = 'exfat' | 'fat32' | 'fat16' | 'apfs' | 'hfs+' | 'ntfs' | 'refs' | 'smb' | 'afp' | 'nfs' | 'other';
export interface VolumeInfo {
  volumeKey: string;            // OS-session key: macOS DeviceIdentifier (disk4s1) / Windows volume GUID path
  mountPath: string;            // temporary; never used as identity
  label: string | null;
  fsType: FsType;
  fsTypeRaw: string;
  volumeUuid: string | null;    // macOS VolumeUUID / Windows volume GUID
  volumeSerial: string | null;  // FAT/exFAT serial as 8 hex chars when obtainable
  capacityBytes: number;
  freeBytes: number;
  readOnly: boolean;
  removable: boolean;
  internal: boolean;
  kind: DeviceKind;
  physicalDiskKey: string | null; // stable key of the physical disk (same value ⇒ same physical drive)
  busProtocol: string | null;
  isDiskImage: boolean;
  isNetwork: boolean;
}

// card.ts
export interface CardFingerprint {
  volumeSerial: string | null;
  label: string | null;
  capacityBytes: number;
  listingHash: string;          // xxh128 over sorted "relPath\tsize\tmtimeMs\n" lines (NFC, '/' separators)
  sampleHash: string;           // xxh128 over first 1 MiB of the first 8 media files in listing order
  fileCount: number;
  totalBytes: number;
}
export interface CardIdentity { cardId: CardId; generation: number; recognition: CardRecognition; shortLabel: string | null; } // shortLabel e.g. "CARD-07"

// drive.ts — content of <root>/_DIT/drive.json
export interface DriveFile { schema: 1; driveId: DriveId; volumeUuid: string | null; name: string; createdAt: IsoUtc; }

// media.ts
export type Category = 'photo' | 'video' | 'audio' | 'other';
export type FileRole = 'primary' | 'sidecar' | 'proxy' | 'thumbnail' | 'system' | 'junk';
export type ExcludeReason = 'junk' | 'system' | 'proxy' | 'thumbnail' | 'user-excluded' | 'os-metadata';
export type TimeSource = 'gps' | 'exif-offset' | 'exif-camera-offset' | 'video-utc' | 'video-local' | 'sidecar' | 'file-mtime' | 'user';
export type TimeConfidence = 'high' | 'medium' | 'low' | 'none';

// project.ts
export type TemplateKind = 'trip' | 'event' | 'project';
export interface ZoneSegment { zone: string; fromUtc: IsoUtc | null; } // IANA zone; null = from project start
export interface CameraClock { cameraKey: string; offsetMinutes: number; source: 'user' | 'gps-calibration' | 'reference-photo' | 'default'; }
export interface ProjectSettings {
  projectId: ProjectId;
  template: TemplateKind;
  name: string;                 // {Location} for trips, {Name} otherwise
  monthLabel: string | null;    // override, e.g. "October–November 2026"
  startDate: string;            // YYYY-MM-DD in project zone (Day 01)
  endDate: string | null;
  zones: ZoneSegment[];         // at least one
  cameraClocks: CameraClock[];
  dayCutoff: string;            // "04:00"
  renameFiles: boolean;         // default true
  dayNightSplit: { enabled: boolean; eveningOffsetMinutes: number }; // default {false, 60}
  requiredCopies: number;       // default 2
}
```

Later phases add (in their Task N.0): `ScanEntry`, `MediaItem`, `MediaGroup`, `TimeResult` (phase 3); `FileRecord`, `Plan`, `PlanItem`, `PlanHash` (phase 4); `JobEvent`, `ProgressSnapshot` (phase 5); `SyncAction`, `QuarantineEntry` (phase 6); API schemas (phase 7).

---

## 4. Library choices (from `docs/research/libraries.md` — read it for versions, caveats and benchmarks)

| Need | Choice (exact pin) | Notes |
| --- | --- | --- |
| xxh128 | `xxhash-addon` 2.1.0 (`XXH3_128` streaming) | 17–26 GB/s; synchronous → call from a worker thread; passing a non-Buffer SIGSEGVs → always go through the typed wrapper in `src/hash/` |
| OS calls | `koffi` 3.3.7 | F_NOCACHE only bypasses the cache for pages not already cached → set F_NOCACHE on the **writer** fd too, so verification reads come from the drive. Node `fs.fsync` already issues F_FULLFSYNC on macOS and FlushFileBuffers on Windows. Windows no-buffering = open flag `0x02000000` + aligned buffers |
| SQLite | `better-sqlite3` 13.0.3 | `journal_mode=DELETE`, `synchronous=FULL`, **`fullfsync=ON`** on macOS; batch commits (~10–19 ms each) |
| Metadata | `exiftool-vendored` 39.2.0 (ExifTool 13.61) | `readRaw`, minimal tag set, `maxProcs` 4; A6400: `OffsetTimeOriginal` present, no SubSec/SerialNumber, `InternalSerialNumber` identifies the body (not available with `-fast2`); preview 1616×1080 |
| Time zones | `temporal-polyfill` 1.0.8 | Temporal API (native in Node 26) |
| Sun times | `suncalc` 2.1.3 | |
| HTTP / WS | `fastify` 5.12.8 + `ws` 8.22.2 | |
| CLI | `commander` 15.1.0 | |
| Validation / logging | `zod` 3.25.76, `pino` 9.14.0 (already in repo from Task 1.2; kept — decision D10) | |
| PDF | `pdfmake` 0.3.14 with an embedded TTF font supporting ș/ț/ă | no Chromium |
| Notifications | macOS: `osascript display notification` (+ `afplay` sound); Windows: SnoreToast via `node-notifier` | node-notifier fails on macOS 15 |
| UI | React 18 + Vite + plain SVG, `@fontsource` fonts bundled | offline |
| Tests | `vitest`; UI e2e with `playwright-core` driving system Chrome (`channel: 'chrome'`) | no browser download |
| TypeScript | 5.x (not 7; typescript-eslint requires < 6.1) | |

## 5. Phases

Each phase has a detailed file with full task text. Task numbering `Task P.T`. Task `P.0` (contracts + dependencies for the phase) always runs first and alone; then the parallel waves listed. Every phase ends with: build, typecheck, lint, all unit tests green; `docs/progress.json` updated; tag `phase-P`.

| Phase | File | Tasks (parallel waves) | Done when |
| --- | --- | --- | --- |
| 1 Foundation | `phase-01-foundation.md` | 1.1 → {1.2 config/log/errors, 1.3 hash+FFI primitives} → 1.4 locks + dependency preflight | CI green on windows-latest; `dit-server --preflight` prints a capability report on macOS |
| 2 Devices | `phase-02-devices.md` | 2.0 → {2.1 macOS provider, 2.2 Windows provider, 2.3 identity} → 2.4 device service + write guards | image-backed exFAT/FAT32 volumes detected, classified `disk-image`, fingerprinted and recognized across re-attach |
| 3 Scan & metadata | `phase-03-scan-metadata.md` | 3.0 → {3.1 scanner+classifier, 3.3 metadata, 3.4 time model} → 3.2 grouping | real ARW samples scan to correct category/time; synthetic fixtures cover every classification rule |
| 4 Registry & planner | `phase-04-registry-planner.md` | 4.0 → {4.1 registry+catalog, 4.2 naming/templates} → {4.3 matching/dedupe, 4.5 destination preflight} → 4.4 planner | a plan for a card image is built, frozen, hashed and revalidated; accounting closes |
| 5 Copy engine | `phase-05-copy-engine.md` | 5.0 → {5.1 IO layer + fault IO, 5.6 MHL + card status} → {5.2 block pipeline, 5.3 verify queue} → 5.4 journal/batching/recovery → 5.5 jobs/scheduler/cascade | a card image copies to two image destinations, verified, MHL valid per `ascmhl verify` |
| **Gate A** | `gate-a.md` | A.1 test infra → {A.2 engine faults, A.3 identity+devices, A.4 time+naming+scan, A.5 registry+planner} → A.6 run, fix, report | all Gate A suites green on macOS (local) and Windows (CI) |
| 6 Verify & sync | `phase-06-verify-sync.md` | 6.0 → {6.1 verify modes + scrub + repair, 6.2 three-way sync} → 6.3 quarantine/versions/migration/replicas/re-plan | sync scenarios (new, moved, modified, deleted, conflict) produce correct proposals and verified results |
| 7 API, CLI, reports | `phase-07-api-cli-reports.md` | 7.0 → {7.1 HTTP+WS, 7.3 reports, 7.4 notifications} → 7.2 CLI | full flow scan→plan→approve→run→verify→report drivable from the CLI with JSON output |
| 8 UI 1 | `phase-08-ui-1.md` | 8.0 design system + shell → {8.1 pickers+device icons, 8.2 template editor, 8.3 plan preview+approve} | plan can be built, edited and approved from the UI |
| 9 UI 2 | `phase-09-ui-2.md` | {9.1 live schematic + status bar, 9.2 reports/history/registry, 9.3 sync view + banners} | live copy visible with per-folder X of Y counters and throughput-driven particles |
| 10 Skill & hardening | `phase-10-skill-hardening.md` | {10.1 skill + start scripts + README, 10.2 performance tuning + benchmark harness} | perf criteria met or deviations documented |
| **Gate B** | `gate-b.md` | B.1 e2e API+CLI → B.2 benchmark → B.3 UI checks → B.4 Windows CI → B.5 final review + fixes | all Gate B checks green; final report written |

Cross-phase dependency rules: phase 5 depends on 1–4; Gate A tests everything through phase 5; phases 8–9 depend only on the phase 7 API contract (UI may start against the contract once 7.0 lands).

## 6. Process rules for the controller

- Branch `v1`; each implementer works in its own git worktree branched from the current `v1` head; after a clean task review the controller merges the task branch into `v1` (`--no-ff`), re-runs build/typecheck/lint/test on `v1`, and records the ledger line.
- Ledger per phase file in `.superpowers/sdd/<phase-file>/progress.md`; `docs/progress.json` is updated at each phase end.
- Model selection: transcription/contract tasks → sonnet; integration tasks → opus for the copy engine, registry, planner, sync, identity; sonnet for UI pages, CLI, notifications; reviewers: opus for phases 2, 4, 5, 6 and gates, sonnet elsewhere.
