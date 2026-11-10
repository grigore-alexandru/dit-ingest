# Phase 1 — Foundation

> Inherits **Global Constraints** from `docs/plans/00-master-plan.md` §1 (read that section first). Spec: `docs/spec/dit-ingest-spec.md`.

**Goal:** a strict-TypeScript pnpm monorepo with build/lint/test/CI, core infrastructure (config, logging, typed errors, clock), the native xxh128 + OS FFI primitives every later phase relies on, the single-instance lock and the dependency preflight.

**Waves:** 1.1 → {1.2, 1.3} in parallel → 1.4.

---

### Task 1.1: Monorepo scaffold, shared domain contracts, CI

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `tsconfig.json` (solution, project references), `eslint.config.js`, `vitest.workspace.ts`, `.nvmrc` (`24`), `.npmrc` (`engine-strict=true`), `.editorconfig`
- Create: `packages/shared/{package.json,tsconfig.json,src/index.ts,src/domain/{ids,status,device,card,drive,media,project,index}.ts}`
- Create: `packages/server/{package.json,tsconfig.json,src/main.ts}`; `packages/cli/{package.json,tsconfig.json,src/index.ts}`; `packages/web/{package.json,tsconfig.json,vite.config.ts,index.html,src/main.tsx}`
- Create: `.github/workflows/ci.yml`
- Test: `packages/shared/src/domain/status.test.ts`, `packages/server/src/main.test.ts`

**Interfaces:**
- Produces: package names `@dit/shared`, `@dit/server`, `@dit/cli`, `@dit/web`; the domain types of master plan §3 exported from `@dit/shared` exactly as written there; root scripts `build`, `typecheck`, `lint`, `test`, `test:gate-a` (placeholder runner that runs `tests/gate-a/**` with vitest — directory may be empty, must exit 0 with `--passWithNoTests`), `test:gate-b` (same for gate-b), `format:check`.

**Requirements:**
- Node `>=24.6` in `engines`; `"type": "module"` everywhere; pnpm workspace with `packages/*`.
- `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `module`/`moduleResolution` `NodeNext` (web: `Bundler` + `jsx: react-jsx`), `target` `ES2023`, `declaration`, `sourceMap`, `composite` for project refs.
- ESLint 9 flat config with `typescript-eslint` strict-type-checked rules for `packages/*/src`, `@typescript-eslint/no-explicit-any: error`, `no-console: warn` in server/cli (logger only), react-hooks plugin for web.
- vitest workspace covering all packages and `tests/`.
- Server `main.ts`: placeholder that exports `async function startServer(): Promise<void>` (logs "not implemented" through console for now is NOT allowed → just resolves) — the real server comes in phase 7; the file exists so builds/link work.
- CLI: `bin` named `dit` in `packages/cli/package.json` pointing to the compiled entry; for now `dit --version` prints the package version.
- Web: Vite React TS app rendering a single `<div id="root">` text "DIT Ingest"; `pnpm --filter @dit/web build` works.
- CI (`.github/workflows/ci.yml`): triggers on push to any branch, PRs, tags `phase-*`/`gate-*`, and `workflow_dispatch`. Jobs: `windows-latest` always; `macos-latest` only on tags or manual dispatch (private-repo macOS minutes are 10×; local macOS runs cover it). Steps: checkout, pnpm/action-setup (pnpm 10), setup-node 24 with pnpm cache, `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`.
- Install only the dependencies needed for phase 1 (typescript, vitest, eslint stack, vite/react for the web skeleton, `@types/node`). Pin exact versions (no `^`).

**Tests:**
- `status.test.ts`: `FILE_STATUSES` has exactly the 9 statuses in the order of master plan §1; type-level check that `FileStatus` accepts `'Verified'` (use `expectTypeOf`).
- `main.test.ts`: `startServer` is a function and resolves.

**Done when:** `pnpm install && pnpm build && pnpm typecheck && pnpm lint && pnpm test` all exit 0 locally; commit; pushing branch `v1` runs CI on windows-latest green (the controller checks CI).

---

### Task 1.2: Config, logging, typed errors, clock, app paths

**Files:**
- Create: `packages/server/src/errors/{dit-error.ts,codes.ts,index.ts}`
- Create: `packages/server/src/config/{app-paths.ts,schema.ts,config.ts,index.ts}`
- Create: `packages/server/src/log/{logger.ts,events.ts,index.ts}`
- Create: `packages/server/src/clock/{clock.ts,index.ts}`
- Tests: colocated `*.test.ts` for each module.

**Interfaces (produces):**
```ts
// errors
export type DitErrorCode = (typeof DIT_ERROR_CODES)[number];
export const DIT_ERROR_CODES = [
  'SOURCE_WRITE_FORBIDDEN','DESTINATION_IS_SOURCE','NO_SPACE','FS_UNSUPPORTED_LARGE_FILE','WRITE_TEST_FAILED',
  'READ_ERROR','UNREADABLE','HASH_MISMATCH','SOURCE_CHANGED','DESTINATION_GONE','SOURCE_GONE','NAME_COLLISION',
  'PLAN_EXPIRED','PLAN_HASH_MISMATCH','PLAN_NOT_APPROVABLE','LOCKED','STALE_LOCK','DEPENDENCY_MISSING',
  'AMBIGUOUS_SOURCE','NOT_FOUND','INVALID_INPUT','INTERNAL',
] as const;
export class DitError extends Error { readonly code: DitErrorCode; readonly details: Readonly<Record<string, unknown>>; constructor(code: DitErrorCode, message: string, details?: Record<string, unknown>, options?: { cause?: unknown }); }
export function isDitError(e: unknown, code?: DitErrorCode): e is DitError;

// app paths
export interface AppPaths { dataDir: string; catalogDb: string; logsDir: string; journalsDir: string; localRegistriesDir: string; configFile: string; tokenFile: string; lockFile: string; }
export function resolveAppPaths(opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; homedir?: string }): AppPaths;
// macOS: ~/Library/Application Support/DIT Ingest ; Windows: %APPDATA%\DIT Ingest ; override with env DIT_DATA_DIR (tests always set this to a temp dir)

// config
export const ConfigSchema: z.ZodType<AppConfig>;
export interface AppConfig {
  server: { port: number /* 47811 */ };
  copy: { blockSizeBytes: number /* 8 MiB, allowed 8–16 MiB */; blocksInFlight: number /* 4 */; smallFileThresholdBytes: number /* 8 MiB */; smallFileParallelism: number /* 3, allowed 2–4 */; batchFiles: number /* 50 */; batchMs: number /* 2000 */; readRetryDelaysMs: number[] /* [250,1000,4000] */; fallbackBlockSizes: number[] /* [1 MiB, 64 KiB] */; verifyRetries: number /* 2 */; suspendAfterConsecutiveFailures: number /* 3 */; alsoMd5: boolean /* false */; paranoid: boolean /* false */; strict: boolean /* false */; cascade: 'auto' | 'parallel' | 'cascade' };
  safety: { requiredCopies: number /* 2 */; quarantineRetentionDays: number /* 30 */; spaceMarginRatio: number /* 0.02 */; spaceMarginMinBytes: number /* 2 GiB */ };
  naming: { dayCutoff: string /* "04:00" */; renameFiles: boolean /* true */; pathWarnLength: number /* 240 */ };
  categories: { skipProxies: boolean /* true */; skipJpegWhenRaw: boolean /* false */; audioCategory: boolean /* true */ };
  health: { reminderDays: number /* 90, allowed 90–180 */ };
  ui: { progressHz: number /* 10 */ };
}
export function loadConfig(paths: AppPaths): Promise<AppConfig>;        // missing file → defaults written; invalid file → DitError INVALID_INPUT with zod issues; never silently resets
export function saveConfig(paths: AppPaths, cfg: AppConfig): Promise<void>; // atomic write (tmp + fsync + rename)
export const DEFAULT_CONFIG: AppConfig;

// logging
export interface Logger { trace/debug/info/warn/error(obj: Record<string, unknown>, msg?: string): void; child(bindings: Record<string, unknown>): Logger; }
export function createLogger(opts: { paths: AppPaths; level?: string; destination?: 'file' | 'memory' }): Logger & { flush(): Promise<void>; memoryRecords?(): ReadonlyArray<Record<string, unknown>> };
// Structured "decision events" used by reports and Claude's narration:
export interface DecisionEvent { kind: 'decision' | 'problem' | 'repair'; sessionId?: string; subject: string; decision: string; reason: string; data?: Record<string, unknown>; atUtc: string; }
export function logDecision(logger: Logger, ev: Omit<DecisionEvent, 'atUtc'>, clock: Clock): void;

// clock
export interface Clock { nowMs(): number; nowUtcIso(): string; monotonicMs(): number; sleep(ms: number): Promise<void>; }
export const systemClock: Clock;
export function createFakeClock(startMs: number): Clock & { advance(ms: number): void };
```

**Requirements:**
- Logger: pino, JSON lines to `<logsDir>/dit-YYYY-MM-DD.log` (UTC date), rotation by day; `memory` destination for tests. Timestamps UTC ISO.
- Config defaults reflect the "Decizii rămase" table: dayCutoff 04:00, requiredCopies 2, quarantine 30 days, proxies skipped, JPEG copied with RAW, audio category on.
- Validation rejects out-of-range values (blockSize outside 8–16 MiB, parallelism outside 2–4, reminderDays outside 90–180).
- No code reads the system time zone; `Clock` is the only time source in engine code.

**Tests:** defaults validate; invalid config → `INVALID_INPUT` and file is untouched; atomic save survives a simulated crash (tmp file left, original intact); `resolveAppPaths` for darwin/win32 with fake env; `DIT_DATA_DIR` override; logger writes JSON lines with UTC time; fake clock advance/sleep.

**Done when:** tests green; build/typecheck/lint green; commit.

---

### Task 1.3: Native xxh128 streaming hash + OS FFI primitives

**Files:**
- Create: `packages/server/src/hash/{xxh128.ts,xxh128.test.ts,index.ts}`
- Create: `packages/server/src/platform/ffi/{index.ts,capabilities.ts,darwin.ts,win32.ts,ffi.test.ts}`
- Modify: `packages/server/package.json` (add `xxhash-addon@2.1.0` and `koffi@3.3.7`, exact versions; add both to root `pnpm.onlyBuiltDependencies` if their install scripts are needed)
- Read: `docs/research/libraries.md` §1–§2 (test vectors, koffi signatures, F_NOCACHE caveat)

**Interfaces (produces):**
```ts
// hash
export interface StreamingHasher { update(chunk: Uint8Array): void; digestHex(): FileHash; } // single use
export function createXxh128(): StreamingHasher;
export function xxh128Hex(data: Uint8Array): FileHash;
export const XXH128_SELF_TEST: { input: 'empty' | 'pattern-1MiB'; expectedHex: string }[]; // test vectors from research doc
export function selfTestXxh128(): { ok: boolean; failures: string[] };

// ffi
export interface FfiCapabilities { platform: 'darwin' | 'win32' | 'other'; nocacheRead: boolean; fullFsync: boolean; renameNoReplace: boolean; hideFile: boolean; preventSleep: boolean; preallocate: boolean; errors: string[]; }
export interface NativeOs {
  // NOTE: setNoCache must be applied to destination WRITER fds as well (pages cached by the write would otherwise satisfy the verify read from RAM).
  capabilities(): FfiCapabilities;
  setNoCache(fd: number): void;                 // darwin: fcntl(fd, F_NOCACHE=48, 1); throws if unsupported
  fullFsync(fd: number): void;                  // darwin: fcntl(fd, F_FULLFSYNC=51) (Node fs.fsync already does this on darwin; keep explicit for dir fds); win32: no-op 
  renameNoReplace(from: string, to: string): void; // darwin: renamex_np(from,to,RENAME_EXCL=0x4); win32: MoveFileExW(from,to,MOVEFILE_WRITE_THROUGH=0x8); EEXIST/ERROR_ALREADY_EXISTS → DitError NAME_COLLISION
  hideFile(path: string): void;                 // win32: SetFileAttributesW(+FILE_ATTRIBUTE_HIDDEN); darwin: no-op (dot prefix used instead)
  preallocate(fd: number, bytes: number): boolean; // darwin: F_PREALLOCATE (F_ALLOCATEALL); win32: false (not supported here) — best effort
  openUncachedReader(path: string): UncachedReader; // darwin: fs.open + setNoCache; win32: CreateFileW(FILE_FLAG_NO_BUFFERING|FILE_FLAG_SEQUENTIAL_SCAN) + ReadFile into sector-aligned memory
  setPreventSleep(on: boolean): void;           // win32: SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED) / ES_CONTINUOUS; darwin: handled by caffeinate in devices (throw here)
}
export interface UncachedReader { readonly cacheBypassed: boolean; read(buffer: Uint8Array, position: number): number; /* bytes read, 0 at EOF; sync, run in worker */ close(): void; }
export function loadNativeOs(): NativeOs; // never throws; failures recorded in capabilities().errors and methods fall back or throw DitError DEPENDENCY_MISSING
```

**Requirements:**
- The hash binding must be native and streaming; output canonical big-endian lowercase hex identical to Python `xxhash.xxh3_128_hexdigest` (test vectors in `docs/research/libraries.md`).
- Fallback reader when uncached is unavailable: plain `fs.readSync` with `cacheBypassed: false` (callers then mark the file for cold verification).
- On Windows uncached reads: request sizes and offsets rounded to the sector size (query `GetDiskFreeSpaceW` bytes-per-sector, default 4096), buffer from `VirtualAlloc` (page-aligned), copy out to the caller buffer; handle the final partial sector (read the rounded-up length, return actual bytes until EOF).
- Every FFI symbol is loaded lazily; missing library/symbol → capability false + error message, no crash.
- macOS tests run locally (temp dir under `os.tmpdir()`); Windows branches covered by CI.

**Tests:** vectors match; streaming over 8 MiB chunks equals one-shot; a 64 MiB random file hashed via `openUncachedReader` equals hash via `fs.readFile`; `renameNoReplace` succeeds onto a free name and throws `NAME_COLLISION` when the target exists, leaving both files intact; `fullFsync` returns without error on darwin; `capabilities()` lists everything true on darwin-arm64; benchmark smoke (not asserted in CI): print GB/s of hashing 1 GiB in 8 MiB chunks.

**Done when:** tests green on macOS locally, CI windows green; commit.

---

### Task 1.4: Single-instance lock, drive lock, dependency preflight

**Files:**
- Create: `packages/server/src/lock/{instance-lock.ts,drive-lock.ts,index.ts}` + tests
- Create: `packages/server/src/preflight/{dependencies.ts,index.ts}` + tests
- Modify: `packages/server/src/main.ts` — add `--preflight` CLI flag handling: prints the preflight JSON report and exits 0 when all required deps OK, 2 otherwise.
- Modify: `packages/server/package.json` — add `exiftool-vendored` (version per research).

**Interfaces (produces):**
```ts
export interface LockInfo { pid: number; hostname: string; startedAtUtc: string; app: 'dit-ingest'; purpose: string; }
export function acquireInstanceLock(paths: AppPaths, port: number, clock: Clock): Promise<{ release(): Promise<void> }>;
// Writes paths.lockFile (exclusive create 'wx'); if it exists and pid alive on same host → DitError LOCKED with holder info;
// if pid dead on same host → stale, taken over (logged decision). Also binds 127.0.0.1:port (EADDRINUSE → LOCKED).
export function acquireDriveLock(driveRoot: string, purpose: string, clock: Clock, guard: WriteGuard): Promise<{ release(): Promise<void> }>;
// <driveRoot>/_DIT/.lock with LockInfo JSON; same-host dead pid → takeover; different host → DitError LOCKED (details.foreignHost=true) — never auto-taken.
export interface WriteGuard { assertWritable(absPath: string): void; } // implemented in phase 2; tests pass a permissive fake
export interface DependencyReport { ok: boolean; items: { name: string; required: boolean; ok: boolean; version?: string; detail?: string; fix?: string }[]; }
export function runDependencyPreflight(deps: { nativeOs: NativeOs; exiftool: () => Promise<string>; paths: AppPaths; platform: NodeJS.Platform }): Promise<DependencyReport>;
```

**Requirements:** checks — xxh128 self-test (required), koffi/FFI capabilities (nocache, fullFsync, renameNoReplace required on darwin/win32; missing nocache = warning: cold verify will cover), ExifTool version via exiftool-vendored (required), perl present on macOS (required for vendored ExifTool), app data dir writable (required), Node version ≥ 24.6 (required). Each failing item has a human `fix` string ("Install Xcode Command Line Tools", etc.). `pid alive` uses `process.kill(pid, 0)` semantics (EPERM = alive).

**Tests:** second acquire in same process → LOCKED; stale lock with dead pid (spawn and exit a child, use its pid) → taken over; foreign host lock → LOCKED never taken; drive lock writes only via guard (fake guard rejecting → throws SOURCE_WRITE_FORBIDDEN and nothing written); preflight report shape with injected failing deps; real preflight on this machine returns ok=true.

**Done when:** tests green; `node packages/server/dist/main.js --preflight` prints a report with ok=true on macOS; commit; tag `phase-1` after the controller's phase check.
