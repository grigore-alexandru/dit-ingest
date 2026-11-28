# DIT Ingest — technical notes

For the user guide see the [README](../README.md).

A local, data-integrity-first offload tool for camera cards. It copies cards (or any folder) to one or more
SSD/HDD destinations with **xxh128-verified** copies, organises them by project and shooting day in the
location's time zone, keeps a registry of cards, drives and files, writes **ASC MHL** manifests, syncs replicas
and produces DIT session reports (JSON / HTML / PDF).

```
Trip - San Francisco - August 2026/
  Photos/Day 01 - 07.08.2026/20260807_181512_A6400_DSC09365.ARW
  Videos/Day 02 - 08.08.2026/…
  ascmhl/           ASC MHL v2 generations
  _DIT/             project.json, Reports/
```

It runs as one engine process on your computer (`127.0.0.1:47811`, token-protected) with:

- a **web UI** (pick sources and destinations, preview the plan, approve, watch live progress, reports, sync);
- the **`dit` CLI** (JSON output, maps 1:1 to the API);
- a **Claude skill** so Claude can drive ingests for you — but never approve them on its own.

## Requirements

- macOS 14+ or Windows 10/11
- [Node.js](https://nodejs.org) **24.6 or newer**
- pnpm 10 (`npm install -g pnpm`, or `corepack enable`)
- macOS: Perl is used by ExifTool (preinstalled). Windows: ExifTool is bundled.

## Start

**macOS** — double-click `scripts/start-mac.command` (or run it in Terminal). The first run installs
dependencies and builds (a minute or two); then the engine starts and the browser opens
http://127.0.0.1:47811.

**Windows** — double-click `scripts\start-win.cmd` (it runs `scripts\start-win.ps1`).

Manually:

```sh
pnpm install
pnpm build
node packages/cli/dist/index.js server start   # or: node packages/server/dist/main.js (foreground)
node packages/cli/dist/index.js open
```

Stop with `node packages/cli/dist/index.js server stop`. Optional: `pnpm --filter @dit/cli link --global` to get
`dit` on your PATH.

App data (catalog, config, logs, API token) lives in `~/Library/Application Support/DIT Ingest` (macOS) or
`%APPDATA%\DIT Ingest` (Windows); set `DIT_DATA_DIR` to use another folder and `DIT_PORT` for another port.

## CLI in one minute

```sh
dit status --pretty
dit scan --folder ~/Desktop/CardDump            # a folder as a read-only source (cards are detected)
dit dest add /Volumes/T7 --name "T7 Shield"     # any drive or folder as destination
dit dest add /Volumes/LaCie --name "LaCie 4TB"
dit project create --name "San Francisco" --start 2026-08-07 --zone America/Los_Angeles
dit plan --project "San Francisco" --pretty      # dry run: folders, days, cameras, space, hash
dit approve <plan-id> --hash <planHash>         # freezes exactly the plan you saw
dit run <plan-id> --wait --pretty
dit verify "San Francisco" --wait
dit report <session-id> --pretty
dit eject <card>
```

Every command prints JSON and exits non-zero on errors (`{"error":{"code","message","details"}}`); two attached
cards without `--source` give `AMBIGUOUS_SOURCE` with the candidates. `dit --help` lists everything.

## Claude skill

```sh
node scripts/install-skill.mjs
```

Then ask Claude things like *"offload the card, we were in San Francisco, the camera was on Romanian time"*.
Claude starts the engine, opens the UI, turns that into project settings (zone `America/Los_Angeles`, camera
clock `+03:00`) and shows them to you, builds the plan and summarises it. **It approves nothing by itself**:
plans, sync deletions, quarantine purges, re-plans with moves and migrations need your explicit yes, and Claude
passes the plan hash only after it. With two cards inserted it asks which one.

## Safety guarantees

- **Sources are read-only.** Nothing is ever written, renamed or deleted on a card or folder source — not even an
  identification file. Every write path goes through a guard that refuses source paths.
- **No overwrites.** Final names are given with an atomic, no-replace rename; name clashes get `_1`, `_2`, …
- **Verify before final name.** Files are written as hidden `.part` files, re-read independently and compared
  (xxh128) with the source; only then renamed. The registry never says *Verified* before that.
- **Nothing is deleted automatically.** Deletions are user-approved and go to `_DIT/Quarantine` (30 days).
- **Full accounting.** Every file on a card ends as copied / already present / duplicate / excluded / failed /
  unreadable; if the sum differs from the card total, the report is red.
- **Safe to format** only when every media file now on the card is verified on at least 2 distinct physical
  drives whose copies can be seen (eject re-reads the card and refuses otherwise). Copies made by ingest and by
  Sync count.
- **Frozen plans.** Approval binds the plan's sha256 hash; if the card or a destination changes, the plan
  expires and must be re-approved.
- **UTC inside, drives by ID.** Time zones only affect folder/day naming; drives are identified by
  `_DIT/drive.json`, never by path or letter.
- **Resumable, durable.** Batched fsync (`F_FULLFSYNC` on macOS), journaled jobs, pause/resume.
- **Local only.** The engine listens on 127.0.0.1, checks Host/Origin and requires a random bearer token stored
  in the app data folder with `0600` permissions.

## Development

```sh
pnpm build && pnpm typecheck && pnpm lint && pnpm test   # full gate
pnpm test:gate-b                                          # end-to-end (real engine + CLI, temp folders)
pnpm --filter @dit/web dev:mock                           # UI against the mock engine
```

Layout: `packages/shared` (domain + zod API contract), `packages/server` (engine + API), `packages/cli`,
`packages/web` (React UI), `skill/dit-ingest`, `scripts/`. Design docs are next to this file.
