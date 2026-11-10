# Library evaluation: DIT Ingest

Date: 2026-11-09. Machine: Apple M3 (4P+4E, 16 GB), macOS 15.7.4, Node v24.6.0 (Homebrew build: it links Homebrew's libuv 1.51.0 and SQLite 3.54.1), pnpm 10.29.3.
All experiments ran in `/private/tmp/claude-501/dit-libeval/`, which has since been deleted. `fixtures/samples/` was only read: size, mtime and ctime were the same before and after, and no files were added.
Versions are the npm `latest` tags on 2026-11-09.

## Summary

| Need | Choice | Version | Notes |
| --- | --- | --- | --- |
| xxh128 hashing | **xxhash-addon** | 2.1.0 | The only package that meets all the requirements. 16–26 GB/s streaming. |
| OS calls (no-cache, sleep) | **koffi** | 3.3.7 (pin exactly) | Prebuilt binaries. Uses fewer native calls than expected: Node already covers fsync and the Windows no-buffering flag. |
| SQLite | **better-sqlite3** | 13.0.3 | N-API prebuilds bundled for darwin-arm64/x64 and win32-x64. No install script. |
| Metadata | **exiftool-vendored** | 39.2.0 (ExifTool 13.61) | `readRaw` + `-fast` with a minimal tag list. 38 files/s per process. |
| HTTP | **fastify** | 5.12.8 | Plugins: `@fastify/websocket` 11.3.7, `@fastify/static` 10.1.10, `fastify-type-provider-zod` 7.0.0 |
| WebSocket | **ws** | 8.22.2 | Used through `@fastify/websocket`. |
| CLI | **commander** | 15.1.0 | ESM-only; needs Node >= 22.12. |
| Validation | **zod** | 4.6.7 | |
| Logging | **pino** | 10.4.0 | Fastify's built-in logger. Add `pino-pretty` 13.2.0 for dev. |
| PDF | **pdfmake** | 0.3.14 | Embed a TTF font, otherwise ș/ț/ă break. |
| Notifications | **own thin wrapper**: `osascript` on macOS, `node-notifier`'s SnoreToast on Windows | node-notifier 12.1.0 | node-notifier's bundled terminal-notifier **failed on macOS 15**. |
| Sunrise/sunset | **suncalc** | 2.1.3 | Now ships ESM, CJS and types. |
| Time zones | **Temporal API** (`temporal-polyfill` 1.0.8 on Node 24) | | Temporal is native in Node 26. luxon 3.7.2 arrives anyway through exiftool-vendored. |
| Tests | **vitest** | 3.2.7 in the scaffold; latest 5.1.0 | |
| Lint | **eslint 9 flat + typescript-eslint** | 9.39.5 / 8.72.2 | ESLint 10.14.0 is also supported. |
| TypeScript | **5.9.x / 6.0.x** | | **Not TS 7.0.2** (the new `latest`): typescript-eslint requires `typescript <6.1.0`. |
| UI | **Vite + React + vite-plugin-svgr** | latest: vite 8.3.7, plugin-react 6.3.0, svgr 5.2.0, react 19.3.1 | The scaffold pins vite 7.3.8, which is fine. |

---

## 1. Native xxh128 (XXH3-128)

### Candidates

| Package | Streaming XXH3-128 | Output | Prebuilds (darwin-arm64 / darwin-x64 / win32-x64) | License | Maintenance | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| **xxhash-addon 2.1.0** (C, N-API, xxHash 0.8.3) | **Yes**: `new XXHash128(seed)`, `.update(buf)`, `.digest()`, `.reset()`, plus a static `hash()` | `Buffer`, 16 bytes, **canonical big-endian**: `digest().toString('hex')` equals `xxhsum -H2` and Python's `xxh3_128_hexdigest` | Yes, all three (also linux glibc/musl and win-arm64) in `prebuilds/`, loaded with `node-gyp-build`. The install script only falls back to node-gyp if loading fails. Works with pnpm's "ignored build scripts". | BSD-2-Clause | One maintainer. 2.1.0 released 2026-03 (previously 2.0.3 in 2024-01). CI covers ASan/UBSan and a sanity suite against xxhsum. | **Choose** |
| @node-rs/xxhash 1.7.8 (Rust, napi-rs) | **No**. `xxh3.Xxh3` streaming `digest()` returns the **64-bit** XXH3. 128-bit exists only as one-shot `xxh3.xxh128()`. | `bigint` (you have to `toString(16).padStart(32,'0')`) | Yes (optionalDependencies per platform) | MIT | Active (2026-09) | Rejected: fails the streaming requirement. One-shot 128 is also slow (below). |
| @perw/hashjunkie 0.6.0 | Yes, as a WHATWG TransformStream with many algorithms | hex | darwin/win32-x64 native, plus a WASM fallback | MIT | Started 2026-04. Bun-first. `main` is a `.ts` file, which Node will not type-strip inside node_modules. | Not suitable |
| @small-zip/xxh3 0.1.7 | No: only `xxh3(path): string` | string | yes | MIT | Single release (2025-08) | Not suitable |
| hash-wasm 4.13.0, xxhash-wasm, xxh3-ts | — | — | — | — | — | Excluded: WASM/JS. Useful as test oracles only. |

### Correctness

Reference vectors came from Python `xxhash` 4.1.0 (bundling the xxHash C library 0.8.4) in a venv. Test patterns are `buf[i] = i % 251`.

| Input | Expected (`xxh3_128_hexdigest`) | xxhash-addon |
| --- | --- | --- |
| empty | `99aa06d3014798d86001c324468d497f` | match (both streaming and one-shot) |
| `"abc"` | `06b05ab6733a618578af5f94892f3950` | match |
| 1 MiB pattern | `53738d98098cabba6e0d7ac36b8c10ff` | match, including when fed in uneven chunks (1, 63, 64, 1000, 4096, …) and as a `Uint8Array` |
| 1 GiB pattern | `3f546495f547848dfe3a961e16a4f660` | match for 8 MiB and 16 MiB chunks |

Notes:
- The seed must be zero: construct with `new XXHash128(Buffer.alloc(8))`. This gives the same result as the unseeded hash.
- @node-rs `xxh128()` with `bigint → hex padStart(32)` also matches, so the bigint is the canonical value.

### Throughput

Test: a 1 GiB in-memory buffer, hashed in `subarray` chunks (no copies). GB = 10⁹ bytes.

| Variant | 8 MiB chunks | 16 MiB chunks |
| --- | --- | --- |
| **xxhash-addon XXHash128 streaming, run 1** (7 reps, median / best) | 17.0 / 18.5 GB/s | 16.0 / 18.7 GB/s |
| **xxhash-addon XXHash128 streaming, run 2** (11 reps, median, range) | **25.7 GB/s** (24.5–25.8) | **24.6 GB/s** (18.9–25.8) |
| @node-rs Xxh3 **64-bit** streaming (for reference) | 12.8–17.0 GB/s | 15.4–17.1 GB/s |
| @node-rs `xxh128` one-shot, called per chunk | 2.0 GB/s | 1.2 GB/s |
| hash-wasm xxh128 streaming (WASM, for reference) | 3.8 GB/s | 3.8 GB/s |
| xxhash-addon one-shot over 1 GiB | 13.6 GB/s | — |

The two xxhash-addon runs differ because of macOS P-core/E-core scheduling. Even the worst case is about 50× faster than a UHS-II card (~0.3 GB/s) and about 15× faster than an NVMe SSD.

### Threads and the event loop

- **There is no async API.** `update()` is a synchronous native call on the calling thread: 16 MiB takes about **0.7 ms**. Hashing 1 GiB in a tight loop on the main thread blocked the event loop for its whole duration (measured: 119 ms, with a maximum event-loop delay of 119 ms).
- **It works in `worker_threads`.** The N-API addon loads in the main thread and in several workers at the same time.
  - A worker fed 16 MiB `ArrayBuffer`s by transfer (3-buffer pool, including the copy into the pool) reached 11.3 GB/s end-to-end, with a main-thread maximum loop delay of 21 ms.
  - One worker hashing a `SharedArrayBuffer` in place reached 18–26 GB/s.
  - Two workers reached about 15 GB/s each; four workers reached 8–14 GB/s each, which is the memory-bandwidth limit.
- **Design implication:** do the copy loop (read, then hash, then write) inside a worker that owns the pooled buffers, so the main thread never touches bulk data.
- **⚠ Safety:** the addon has no runtime type check (by design: the README tells you to rely on TypeScript). `update('abc')` and `update(42)` each **crashed the process with SIGSEGV**. Wrap it in a tiny module that only accepts `Uint8Array`/`Buffer`, and never pass it `any`.

### Alternative

If xxhash-addon is abandoned, a small napi-rs addon using the `xxhash-rust` crate (`Xxh3::digest128`) can be built in CI. That addon could also take on the no-cache I/O work from §2.

---

## 2. OS calls without a compiler on the user's machine

### What Node already does (measured or confirmed)

| Need | macOS | Windows |
| --- | --- | --- |
| Flush to stable storage | `fs.fsync()` / `fs.fdatasync()` **already issue `F_FULLFSYNC`**. Measured on a 4 KiB write + sync: `fs.fsyncSync` 3.07 ms median, `fcntl(F_FULLFSYNC)` 3.06 ms, plain libc `fsync()` 0.03 ms, `F_BARRIERFSYNC` 0.41 ms. libuv tries `F_FULLFSYNC`, then `F_BARRIERFSYNC`, then `fsync`. | `fs.fsync()` maps to libuv `FlushFileBuffers`. No FFI is needed. |
| Unbuffered read | No API. Needs `fcntl(F_NOCACHE)` through FFI. | `fs.openSync(path, fs.constants.O_RDONLY \| 0x02000000)`. libuv's `UV_FS_O_DIRECT = 0x02000000` maps to `FILE_FLAG_NO_BUFFERING` (see `uv/win.h`). Node does not export `O_DIRECT` on Windows, so pass the number. Buffers and offsets must be sector-aligned (see below). |
| Prevent sleep | Spawn `caffeinate -i -w <pid>` (the spec's approach; no FFI). | `SetThreadExecutionState` through FFI. |

### Options compared

| | koffi 3.3.7 | napi-rs addon (Rust 1.88 here) | node-addon-api C++ |
| --- | --- | --- | --- |
| Compiler on user machine | No: per-platform optional packages `@koromix/koffi-<os>-<arch>` (~1.2 MB each). Loads under pnpm without running build scripts. | No, if CI builds and publishes the `.node` files for darwin-arm64, darwin-x64 and win32-x64. | No, if prebuilt with prebuildify in CI; otherwise needs node-gyp, Python and MSVC/Xcode. |
| Our CI burden | none | A macOS + Windows build matrix, then publishing or vendoring the binaries | Same as napi-rs, plus C++ memory-safety risk |
| Effort for 5–6 syscalls | ~50 lines of TypeScript | A Rust crate (`libc`, `windows-sys`), a build pipeline and loader code | Similar to napi-rs |
| Risks | One maintainer. Releases are frequent: 3.0 was a rewrite (2026-05), and there were 8 releases in Sept–Nov 2026. Pin the exact version. Variadic functions cannot run `.async`. | Ownership of the binaries; Windows signing questions | Same |
| Worker threads | Tested: loads and runs inside a `Worker` | yes | yes |

**Recommendation: koffi, behind a `platform/` interface** (`setNoCache(fd)`, `fullSync(fd)`, `alignedBuffer(size)`, `preventSleep()`). If koffi causes trouble, the interface can be re-implemented as a napi-rs addon without touching callers. A napi-rs addon becomes worth its CI cost only if we later move the whole read→hash→write loop native.

### macOS prototype (koffi)

```ts
const libc = koffi.load('libSystem.B.dylib');
// fcntl is VARIADIC: on darwin-arm64, variadic args travel on the stack, so it MUST be declared with '...'
const fcntl = libc.func('int fcntl(int fd, int cmd, ...)');
fcntl(fd, 48 /* F_NOCACHE */, 'int', 1);   // returned 0
fcntl(fd, 51 /* F_FULLFSYNC */);           // returned 0 (APFS and exFAT); errno through koffi.errno()
// Variadic functions have no .async(). For F_FULLFSYNC (no 3rd argument), the non-variadic
// prototype 'int fcntl(int fd, int cmd)' is ABI-safe and can run on koffi's thread pool:
fcntl2.async(fd, 51, cb) // returned 0
```

On a bad fd, the call returned -1 with errno 9 (EBADF).

#### Cache-bypass proof

Throughput alone cannot prove the cache is bypassed: on the M3's internal SSD, a disk read (~3.1–3.5 GB/s) is close to a cached read (~4.8–6 GB/s). So the test also tracked:
- the physical device's `Bytes (Read)` counter, from `ioreg IOBlockStorageDriver` (no root needed);
- page residency, from `mmap` + `mincore` called through koffi.

Test file: 512 MiB, read with 16 MiB `fs.readSync` calls.

| Step | F_NOCACHE | GB/s | Physical read | Resident after |
| --- | --- | --- | --- | --- |
| Write with F_NOCACHE on the write fd, then F_FULLFSYNC | — | — | — | **0 %** |
| 1. Read (cold) | yes | 3.14 | **522 MiB** | 0 % |
| 2. Read again | yes | 3.20 | **516 MiB** | 0 % (not cached) |
| 3. Normal read (cold) | no | 3.51 | 512 MiB | 100 % |
| 4. Normal read (hot) | no | 4.84 | **1 MiB** | 100 % |
| 5. Read while pages are resident | yes | 6.06 | **17 MiB** | 100 % |
| 6. Rewrite without F_NOCACHE, then fsync; read | yes | 3.84 | **1 MiB** | 100 % |

The same test on an **exFAT disk image, mounted on macOS 15 through FSKit** (exFAT is now a user-space filesystem), gave the same pattern: 512 MiB physical read for cold F_NOCACHE reads, 0 MiB once pages were resident. On that volume, `F_NOCACHE` and `F_FULLFSYNC` both returned 0.

**Key finding:** F_NOCACHE does **not** evict pages already in the cache. If the copier writes through the cache, a later F_NOCACHE verify read is served from RAM (rows 5 and 6). This is exactly the failure the spec warns about.
- **Set F_NOCACHE on the destination *write* fd as well.** Pages written that way are not retained (0 % resident), so verification really reads the disk.
- Write throughput with F_NOCACHE was not measurably worse: 1.5–2.2 GB/s with versus 1.2–2.0 GB/s without, on a 99 %-full disk, so the numbers are noisy.
- Add a startup self-test per destination volume: write a small file with F_NOCACHE, then check `mincore` residency is 0. If it is not 0, use the cold-verify fallback.

### Windows signatures for koffi

These were not run here (no Windows machine), but the prototypes parse in koffi 3.3.7 and `sizeof(OVERLAPPED)` is 32.

```ts
const k32 = koffi.load('kernel32.dll');
const HANDLE = koffi.pointer('HANDLE', koffi.opaque());
const OVERLAPPED = koffi.struct('OVERLAPPED', { Internal: 'uintptr_t', InternalHigh: 'uintptr_t', Offset: 'uint32_t', OffsetHigh: 'uint32_t', hEvent: 'void *' });
const CreateFileW = k32.func('HANDLE __stdcall CreateFileW(const char16_t *lpFileName, uint32_t dwDesiredAccess, uint32_t dwShareMode, void *lpSecurityAttributes, uint32_t dwCreationDisposition, uint32_t dwFlagsAndAttributes, HANDLE hTemplateFile)');
const ReadFile = k32.func('bool __stdcall ReadFile(HANDLE hFile, void *lpBuffer, uint32_t nNumberOfBytesToRead, _Out_ uint32_t *lpNumberOfBytesRead, OVERLAPPED *lpOverlapped)');
const FlushFileBuffers = k32.func('bool __stdcall FlushFileBuffers(HANDLE hFile)');
const CloseHandle = k32.func('bool __stdcall CloseHandle(HANDLE hObject)');
const SetThreadExecutionState = k32.func('uint32_t __stdcall SetThreadExecutionState(uint32_t esFlags)');
const VirtualAlloc = k32.func('void * __stdcall VirtualAlloc(void *lpAddress, size_t dwSize, uint32_t flAllocationType, uint32_t flProtect)');
const VirtualFree = k32.func('bool __stdcall VirtualFree(void *lpAddress, size_t dwSize, uint32_t dwFreeType)');
const GetDiskFreeSpaceW = k32.func('bool __stdcall GetDiskFreeSpaceW(const char16_t *root, _Out_ uint32_t *spc, _Out_ uint32_t *bytesPerSector, _Out_ uint32_t *freeClusters, _Out_ uint32_t *totalClusters)');
const GetLastError = k32.func('uint32_t __stdcall GetLastError()'); // call immediately after a failure; best-effort
```

Constants:

| Name | Value |
| --- | --- |
| `GENERIC_READ` | `0x80000000` |
| `FILE_SHARE_READ` | `1` |
| `OPEN_EXISTING` | `3` |
| `FILE_FLAG_NO_BUFFERING` | `0x20000000` |
| `FILE_FLAG_SEQUENTIAL_SCAN` | `0x08000000` |
| `MEM_COMMIT \| MEM_RESERVE` | `0x3000` |
| `PAGE_READWRITE` | `4` |
| `MEM_RELEASE` | `0x8000` |
| `ES_CONTINUOUS` | `0x80000000` |
| `ES_SYSTEM_REQUIRED` | `0x1` |

Notes:
- **Simplest Windows path:** open with Node using `O_RDONLY | 0x02000000` (no-buffering), and read with `fs.read` into an **aligned** buffer. Get an aligned buffer in one of two ways:
  - over-allocate a Buffer by 4096 bytes and `subarray` it at `4096 - (koffi.address(buf) % 4096n)`;
  - use `VirtualAlloc` together with `koffi.view(ptr, len)`, which returns a page-aligned `ArrayBuffer`. Both techniques were tested on macOS with `posix_memalign`, and `fs.readSync` read into the view correctly.
- Request sizes and offsets must be multiples of 4096; 8 and 16 MiB chunks are. At end of file a full-size request returns a short count, which is allowed.
- `CreateFileW` and `ReadFile` are only needed if we drop Node's fd path.
- `SetThreadExecutionState` applies **per thread**. Call it on the long-lived main thread with `ES_CONTINUOUS | ES_SYSTEM_REQUIRED`, never from a koffi `.async` pool thread. Clear it with `ES_CONTINUOUS` alone.
- **To verify in Windows CI:** that no-buffering reads hit the disk after a cached write. Use the `\PhysicalDisk(_Total)\Disk Read Bytes/sec` counter, which is the equivalent of the ioreg test above.

---

## 3. SQLite: better-sqlite3 vs node:sqlite

| | better-sqlite3 13.0.3 | node:sqlite (Node 24.6) |
| --- | --- | --- |
| Install | **Prebuilt N-API binaries ship inside the package** (`prebuilds/darwin-arm64.node`, `darwin-x64`, `win32-x64`, …). There is no install script (≥13 dropped prebuild-install), so no compiler and no GitHub download are needed. Unpacked size 27 MB. Requires Node ≥22. | Built in |
| SQLite version | 3.53.4, bundled, so the same on every OS | **Depends on how Node was built.** This Homebrew Node links the system's `libsqlite3` 3.54.1, while `process.versions.sqlite` reports 3.50.4. Official builds bundle their own. |
| Stability | Mature, stable API | Stability 1.1 (active development). Emits `ExperimentalWarning: SQLite is an experimental feature` on every start; no flag needed. |
| Transactions | `db.transaction(fn)`: nested via savepoints, rolls back on throw | Manual `BEGIN`/`COMMIT`/`ROLLBACK`; has a `db.isTransaction` getter |
| Helpers | `pragma()`, `backup()`, user-defined functions, `safeIntegers` | `function`, `aggregate`, sessions/changesets, module-level `backup()`, `setReadBigInts` |
| Worker threads | yes (one connection per thread) | yes |

Both drivers were run through the same adapter: `journal_mode=DELETE` (returned `delete`), `synchronous=FULL` (2), `PRAGMA user_version` migrations (idempotent, each in a transaction), 2000 rows inserted in 40 transactions of 50, a rollback-on-throw check, and `integrity_check`. Everything passed on both drivers.

| Volume | fullfsync | better-sqlite3 ms/commit | node:sqlite ms/commit |
| --- | --- | --- | --- |
| Internal APFS | ON | 9.9 | 10.3 |
| Internal APFS | OFF | 1.08 | 0.91 |
| exFAT (FSKit, disk image) | ON | 19.2 | 16.4 |
| exFAT (FSKit, disk image) | OFF | 6.7 | 6.6 |

Other checks on that exFAT volume:
- **Cross-process locking works.** A second *process* got `SQLITE_BUSY` on `BEGIN IMMEDIATE`. This matters because the server and the CLI may both open the registry.
- macOS created an AppleDouble `._DIT` file next to `_DIT`. The card and drive scanners must ignore `._*` files.

**Decision: better-sqlite3 13.0.3.** It gives the same SQLite on macOS and Windows, a stable API, `transaction()`, and no warning in CLI output. node:sqlite is the fallback if native modules ever become a problem. Keep the DB layer behind a small interface: the adapter used in this test was about 10 lines.

**Required pragmas on every open:**
- `journal_mode=DELETE`
- `synchronous=FULL`
- **`fullfsync=ON`**: SQLite defaults it to OFF, and without it macOS commits are not durable on external drives
- `foreign_keys=ON`
- `busy_timeout=5000`

Migrations: track the schema in `PRAGMA user_version`, and apply one transaction per migration. At ~10–20 ms per commit, one commit per batch of 50 files is negligible.

---

## 4. exiftool-vendored 39.2.0

### Packaging
- On macOS and Linux it pulls `exiftool-vendored.pl` 13.61.0 (21 MB, the Perl distribution of ExifTool) and runs it with the **system perl**. Here that is `/usr/bin/perl` 5.34.1. The `checkPerl` option is on by default for non-Windows platforms.
- Apple has warned since macOS 10.15 that scripting runtimes may be removed. Add a startup dependency check, and keep `exiftoolPath` configurable so a Homebrew `exiftool` can be used instead (the spec already mentions Homebrew).
- On Windows it pulls `exiftool-vendored.exe` 13.61.0 (35 MB, `os: win32`): ExifTool's Windows build with its own bundled Perl, so it needs no system Perl.
- Dependencies: `batch-cluster`, `luxon`, `@photostructure/tz-lookup`, `he`.

### `-stay_open` and `maxProcs`
- It always runs `exiftool -stay_open True -@ -` worker processes, managed by batch-cluster: the default `maxTasksPerProcess` is 500, `taskTimeoutMillis` is 30 s, and a health check runs every 30 s.
- The default `maxProcs` is `ceil(cpus/4)`, which is **2 on this M3**.
- The first call costs about **0.53 s** (perl spawn plus module load).
- Each task handles one file. Throughput comes from running processes in parallel, not from batching files into one command.

### `-charset filename=utf8`
- exiftool-vendored already adds `-charset filename=utf8` to every read, readRaw, write and extract task **on win32** (`Utf8FilenameCharsetArgs`). Nothing extra is needed.
- If we ever spawn ExifTool ourselves on Windows, we must add the flag ourselves.
- Paths containing `\r`, `\n` or `\0` are rejected.

### Reading a minimal tag set
- `read()` always appends `-all`, so it cannot be restricted. Use `readRaw(file, { readArgs: ['-fast', '-DateTimeOriginal', …] })`, which returns strings and numbers without date parsing.
- **Do not use `-fast2`:** it skips MakerNotes and therefore loses `InternalSerialNumber`.
- With the default `useMWG: true`, the plain `DateTimeOriginal` returned by readRaw is the **MWG composite**, which carries the offset (`2026:08:08 10:19:17+01:00`). Request `-ExifIFD:DateTimeOriginal` with `-G1` (or set `useMWG: false`) to get the raw value.

### Benchmark: 50 A6400 ARW files (25 MB each), 8 tags

Tags read: `DateTimeOriginal, SubSecTimeOriginal, OffsetTimeOriginal, Make, Model, SerialNumber, InternalSerialNumber, ImageWidth`. Files were read from the internal SSD.

| Mode | files/s (median of 3) |
| --- | --- |
| readRaw `-fast`, maxProcs=1 | **38.5** |
| readRaw `-fast`, maxProcs=2 (default singleton) | 64–77 |
| readRaw `-fast`, maxProcs=4 | **139** |
| readRaw `-fast`, maxProcs=8 | **227** |
| readRaw `-fast2`, maxProcs=4 (loses InternalSerialNumber) | 189 |
| `read()` all tags with date parsing, maxProcs=4 | 59 |
| One CLI invocation, 50 files, no stay_open | 39 |

Recommendation: a dedicated `ExifTool({ maxProcs: 4, minDelayBetweenSpawnMillis: 0 })` for the card scan. That reads 3,000 files in about 22 s from SSD; on a card, card latency will dominate. Call `await exiftool.end()` on shutdown.

### What an A6400 ARW actually contains

All 169 samples were checked.

| Tag | Value / presence |
| --- | --- |
| `ExifIFD:DateTimeOriginal` / `CreateDate`, `IFD0:ModifyDate`, `Sony:SonyDateTime` | `2026:08:08 10:19:17`. All the same; whole seconds only. |
| `ExifIFD:OffsetTimeOriginal` / `OffsetTime` / `OffsetTimeDigitized` | `+01:00`, present in 169/169. The camera records its offset. |
| `SubSecTimeOriginal` | **Absent** (169/169). Only 128 distinct timestamps across 169 files, so order shots within the same second by file name (DSCnnnnn). |
| `ExifIFD:SerialNumber` | **Absent** |
| `Sony:InternalSerialNumber` | `9dfe0000d20d` (MakerNotes). **Use this as the body ID.** |
| `Sony:ShutterCount` / `ShutterCount2` / `ShutterCount3` | `50225` in **all 169 files**, so it is not usable for ordering or identity |
| `IFD0:Make` / `Model` | `SONY` / `ILCE-6400` |
| `ImageWidth` | 6048 (`SubIFD`) |
| `System:FileModifyDate` | Interpreted in the host time zone, so not reliable as capture time |

`read()` parsing produced `DateTimeOriginal` → ExifDateTime `2026-08-08T10:19:17+01:00`, with `tzSource: "OffsetTimeOriginal"` and `inferredZone: false`.

### Date and time options
- `backfillTimezones` (default true)
- `inferTimezoneFromDatestamps` (default true since v35.2)
- `inferTimezoneFromTimeStamp` (false)
- `preferTimezoneInferenceFromGps` (false)
- `defaultVideosToUTC` (true: QuickTime dates are UTC)
- `adjustTimeZoneIfDaylightSavings`
- `geoTz` (GPS → zone, using tz-lookup)
- `keepUTCTime`
- `Settings.allowArchaicTimezoneOffsets`

For DIT time logic, read raw values and do the zone math ourselves (§5). Use `ExifDateTime.rawValue` / `tzSource` only as hints.

### Preview and thumbnail extraction

All outputs went to the tmp dir, never next to the source.

| Call | Result |
| --- | --- |
| `extractPreview` → `PreviewImage` | 1616×1080 JPEG, 0.63–0.75 MB, ~27–47 ms |
| `extractThumbnail` → `ThumbnailImage` | 160×120 JPEG, ~8 KB, ~25 ms |
| `extractJpgFromRaw` | **Fails** ("0 output files created"): A6400 ARW has no `JpgFromRaw` |
| `extractBinaryTagToBuffer('PreviewImage', f)` (no temp file), maxProcs=4 | **92 files/s** |
| `extractBinaryTagToBuffer('ThumbnailImage', f)` (no temp file), maxProcs=4 | **157 files/s** |

Use `extractBinaryTagToBuffer` for on-screen thumbnails, generated lazily as the spec requires.

**Read-only safety:**
- Only `read`, `readRaw` and `extract*` are used against sources. Never call `write`, `deleteAllTags`, `rewriteAllTags`, or pass `-overwrite_original`.
- `forceWrite` defaults to false.
- Extraction writes only to the given `dest`.

---

## 5. Other choices

- **HTTP: fastify 5.12.8.**
  - Node-first and mature. Pino is its built-in logger (pino 10 supported), it has an injection-based test API (`light-my-request`), and Zod schemas plug in through `fastify-type-provider-zod` 7.0.0 (needs zod ≥4.1.5 and fastify ^5.5).
  - WebSocket support comes from `@fastify/websocket` 11.3.7 (built on ws ^8.16); static UI files from `@fastify/static` 10.1.10.
  - Alternatives:
    - *hono 4.13.17 + @hono/node-server 2.1.6*: good typed RPC client for the React UI, but WebSocket support needs `@hono/node-ws`, whose peer is `@hono/node-server ^1.19`, which does **not** cover 2.x.
    - *node:http*: no routing, validation or static serving; too much glue code.
  - Bind to `127.0.0.1` only.
- **WebSocket: ws 8.22.2** (through @fastify/websocket). The optional `bufferutil` / `utf-8-validate` add-ons are not needed.
- **CLI: commander 15.1.0.** ESM-only, requires Node ≥22.12, ships its own types. Alternative: `node:util.parseArgs` for trivial commands.
- **Validation: zod 4.6.7.** Share schemas between server, CLI and UI from `packages/shared`.
- **Logging: pino 10.4.0**, with transports in a worker thread via thread-stream. Use `pino-pretty` 13.2.0 only in dev. Write JSON logs to `_DIT/Logs`.
- **PDF: pdfmake 0.3.14** (on top of pdfkit 0.20.2; no Chromium; ~12 MB + 10 MB pdfkit + 6 MB fontkit).
  - Test: a 2,000-row table rendered to 55 pages in **479 ms**, producing a 326 KB file.
  - **Text extraction with pypdf confirmed** that `Brașov, reușită, țânțar_ăîâșț` round-trips correctly with the bundled embedded **Roboto** TTF.
  - With pdfkit's built-in Helvetica (WinAnsi), the same text came out garbled (`Bra!–ðv`). Always embed a TTF.
  - Call `pdfmake.setLocalAccessPolicy()` / `setUrlAccessPolicy()` to silence the warning and lock down file access.
  - For non-Latin path names, bundle a font such as Noto Sans.
  - pdfkit directly is the alternative if we need low-level drawing.
- **Notifications: node-notifier 12.1.0** (revived 2026-10; ESM).
  - Bundles terminal-notifier **3.0.0 as a universal binary (arm64 + x86_64; Rosetta not needed), ad-hoc signed**, plus SnoreToast 0.9.1 (x64) and 0.7.0 (x86), and notifu.
  - **On macOS 15.7.4 the call failed:** `Could not request notification permission: Notifications are not allowed for this application`. The ad-hoc-signed bundle cannot obtain authorization from UNUserNotificationCenter.
  - Its `engines` field (`^24.15.0`) also excludes Node 24.6.
  - **Use our own small wrapper instead:**
    - macOS: `osascript -e 'display notification … with title … sound name "Glass"'`. It exited 0 here; the notification is attributed to Script Editor, and whether it is shown depends on that app's notification setting.
    - Windows: SnoreToast with `appID`, taken from node-notifier or bundled directly (LGPL-3).
  - Always keep the in-app banner and sound as the primary signal.
- **Sunrise/sunset: suncalc 2.1.3.** Revived 2026-07 with ESM, CJS and bundled types; use named imports (`import { getTimes } from 'suncalc'`; there is no default export). Bucharest on 2026-06-21 gave sunrise 05:31 and sunset 21:03 (+03:00). The `license` field is missing from package.json; the repository is BSD-2-Clause.
- **Time zones:** use the **Temporal API**.
  - Node 24 has no global `Temporal`. `--harmony-temporal` exists, but V8 13.6 labels it "in progress / experimental".
  - **Node 26 ships Temporal enabled by default** (V8 14.6). It became LTS in 2026-10.
  - On Node 24, use `temporal-polyfill` 1.0.8 (1.1 MB unpacked).
  - Temporal's types match the domain: `PlainDateTime` for camera-local clocks, `ZonedDateTime` with IANA zones, and **explicit DST disambiguation**. In the test, `03:30` on 2026-10-25 in Europe/Bucharest **threw "Ambiguous offset"** with `disambiguation: 'reject'`.
  - luxon 3.7.2, already present through exiftool-vendored, **silently picked +02:00** for the same input.
  - date-fns-tz 3.2.0 has not been released since 2024-09.
  - Only convert at the ExifTool boundary.
- **Tests: vitest.** The scaffold pins 3.2.7; the latest is 5.1.0 (Node ^22.12 / ^24 / ≥26, vite 6–8 peer). The scaffold's `pnpm test` ran here: 4 tests passed.
- **Lint: ESLint 9.39.5 flat config + typescript-eslint 8.72.2** (`strictTypeChecked` with `projectService: true`). The scaffold's `pnpm lint` ran clean. ESLint 10.14.0 is out, and typescript-eslint supports `^8.57 || ^9 || ^10`, so upgrading is optional.
- **TypeScript:** keep **5.9.x or 6.0.x**.
  - `typescript@latest` is now **7.0.2**, the Go-native compiler, shipped as per-platform binaries. typescript-eslint's peer range is `>=4.8.4 <6.1.0`, so type-aware linting breaks on 7.
  - Pin the exact version, and never use `pnpm add typescript` without a version.
  - TS 7 could later be used only for `tsc -b` speed.
- **Monorepo:** pnpm workspaces (`packages/shared|server|cli|web`, as already scaffolded) plus TypeScript project references.
  - Root `tsconfig.json` is solution-style (`files: []` plus `references`). Each Node package sets `composite: true` and is built with `tsc -b`.
  - The web package gets `noEmit` / `moduleResolution: bundler` and is built by Vite.
  - Use `erasableSyntaxOnly`, `verbatimModuleSyntax`, and `rewriteRelativeImportExtensions` so Node 24's built-in type stripping can run the server and CLI `.ts` files directly in dev. Tested: `process.features.typescript === 'strip'`, no warning, and a workspace package whose `exports` points to `./src/index.ts` loads through the pnpm symlink, because the real path is not under node_modules.
  - Put native deps (xxhash-addon, better-sqlite3, koffi) only in server/CLI packages, never in `web`.
- **UI: Vite + @vitejs/plugin-react + vite-plugin-svgr.**
  - Latest versions: vite 8.3.7 (Rolldown-based, Node ^20.19 or ≥22.12), plugin-react 6.3.0 (requires vite ^8), vite-plugin-svgr 5.2.0 (any vite ≥3), react 19.3.1.
  - The scaffold's vite 7.3.8 is fine. If upgrading to vite 8, upgrade plugin-react to 6 at the same time.
  - Import SVGs as `./icon.svg?react` (component) or as a plain URL. Add `"types": ["vite/client", "vite-plugin-svgr/client"]`.

## Follow-ups for the plan
1. A typed `hash/` wrapper around xxhash-addon, and a copy worker that owns pooled 16 MiB buffers.
2. A `platform/` module:
   - macOS: F_NOCACHE on **both** the write and verify fds; startup self-test using mincore.
   - Windows: no-buffering through `0x02000000` with aligned buffers, `SetThreadExecutionState`, and a Windows CI test of disk read bytes.
3. Registry opens with `fullfsync=ON`.
4. ExifTool dependency check (perl present, version); a dedicated `maxProcs: 4` instance; `readRaw` + `-fast` (never `-fast2`).
5. Ignore `._*` AppleDouble files on exFAT.
6. Decide between Node 24 LTS (≥24.15) and moving to Node 26 LTS (native Temporal). All native deps are N-API, so they carry over.
