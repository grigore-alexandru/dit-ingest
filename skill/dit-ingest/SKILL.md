---
name: dit-ingest
description: Offload camera cards (or folders) to SSD/HDD with DIT Ingest — xxh128-verified copies organised by project and shooting day, registry, sync, reports. Use when the user wants to ingest/offload/back up a card, check ingest status, verify or sync drives, eject a card, or get a DIT report.
---

# DIT Ingest

DIT Ingest is a local engine (HTTP + WebSocket on 127.0.0.1) with a web UI and a `dit` CLI. The engine copies
camera cards to one or more destination drives with verified xxh128 copies, organises files as
`Trip - {Location} - {Month YYYY}/{Photos|Videos|Audio}/Day {NN} - {DD.MM.YYYY}/`, keeps a registry of cards,
drives and files, writes ASC MHL manifests and produces session reports.

The CLI lives in the DIT Ingest folder: `node "<repo>/packages/cli/dist/index.js"` (call it `dit` below; if
the user linked it, `dit` is on PATH). `scripts/install-skill.mjs` fills in the folder; if you still see a
placeholder, ask where DIT Ingest was downloaded. Every command prints JSON (add `--pretty` only to show the user a summary)
and exits non-zero on errors with `{"error":{"code","message","details"}}`.

## Talking to the user

The user may know nothing about terminals or DIT work. Do the commands yourself; never ask them to type one.
Answer in their language, in plain words ("your card", "your SSD", "a second copy"), not command names, hashes
or error codes. Keep the screen open so they can watch, and say where to look ("the Ingest tab"). When you
need a decision, ask one clear question.

## Start

1. `dit server start` — starts the engine detached if it is not running (any other command auto-starts it too).
2. `dit open` — opens the web UI (http://127.0.0.1:47811) so the user can watch progress.
3. `dit status --pretty` — tell the user what is attached: cards/folders, destination drives, running jobs,
   files that exist in a single copy.

If the build is missing, run `pnpm install` then `pnpm build` in `<repo>` (or the start script
`scripts/start-mac.command` / `scripts\start-win.cmd`). Node.js 24.6 or newer is required.

## Workflow

1. **Sources.** Cards are detected automatically. A plain folder can be a source: `dit scan --folder <path>`
   (read-only — nothing is ever written to a source). `dit scan` rescans everything and reports files, cameras
   and the first/last capture time.
2. **Destinations.** Connected DIT drives appear automatically. A new drive or folder:
   `dit dest add <path> --name "<drive name>"` (creates `_DIT/drive.json` there).
3. **Project settings from natural language.** Turn what the user says into explicit settings, then SHOW
   them and get a confirmation before planning:
   - "we were in San Francisco" → template `trip`, name `San Francisco`, zone `America/Los_Angeles`.
   - "the camera was on Romanian time" → the camera clock showed Romanian wall-clock time, so the camera
     clock offset (camera wall clock − UTC) is Romania's UTC offset on the shooting dates: `+03:00` in summer
     (EEST, last Sunday of March → last Sunday of October), `+02:00` in winter (EET). The engine converts to
     the project zone (San Francisco) for days and file names. Pass it per camera:
     `dit plan edit <plan-id> --camera-offset <cameraKey>=+03:00` (camera keys come from the plan's
     `cameras[]`; the edit returns the plan with a new hash). Show the corrected days before approval.
   - "a wedding in Cluj" → template `event`, name `Wedding Cluj`, zone `Europe/Bucharest`.
   - Dates: start date = first shooting day in the project zone; add `--end` only if the user gives one.
   - Day cutoff defaults to 04:00 (shots before 04:00 belong to the previous day).
     Show something like:

   > Project: **Trip - San Francisco - August 2026** · zone America/Los_Angeles · start 2026-08-07 ·
   > camera A6400 clock +03:00 (Romanian summer time) · files renamed `YYYYMMDD_HHMMSS_Camera_Original`.
   > OK to plan with these settings?

   Then: `dit project create --name "San Francisco" --start 2026-08-07 --zone America/Los_Angeles [--template trip] [--camera-offset <key>=+03:00]`.

4. **Plan (dry run).** `dit plan --project "<name or id>" [--source <card>] [--dest <drive>]…`. Nothing is
   written. Summarise for the user: project folder, days and file counts, cameras and clock offsets,
   destinations (new / already present / conflicts, space), warnings, blockers and the `planHash`.
   If the plan has an inbox (files outside the project dates) or other blockers, explain them; the user decides.
5. **Approve.** Only after the user explicitly says yes to _this_ plan:
   `dit approve <plan-id> --hash <planHash>`. If the plan changed, the engine answers `PLAN_HASH_MISMATCH` —
   show the new plan and ask again.
6. **Run.** `dit run <plan-id>` (add `--wait` to block until done; otherwise poll `dit job <job-id>`). The UI
   shows live progress. A changed card/destination expires the plan (`PLAN_EXPIRED`): re-plan and re-approve.
7. **Verify / report.** `dit verify <project|drive> [--cold] --wait`, then `dit report <session-id> --pretty`.
   You may write a short narrative of the session and attach it with
   `dit report <session-id> --narrative-file <file>` (facts only, from the report).
8. **Sync replicas.** `dit sync <project>` proposes actions between the master and the backup drive. Approve
   with `dit sync <project> --approve <proposal-id> --hash <proposalHash> --actions <id,id,…> --wait`.
   Sync only works when the project is **already on both drives** (it was copied to two destinations at least
   once). It cannot create the first backup of a project that lives on one drive: for that, plan the card
   again with both drives as destinations (files already there are not copied twice). If the card is gone,
   say that DIT Ingest cannot make a verified second copy of that project yet.
9. **Rename ingested files.** Write `{"renames":[{"from":"…","to":"…"}]}` (paths inside the project folder)
   to a file, `dit rename <project> --map <file.json>`, show the user the old and new names, and only after
   their yes `dit rename approve <proposal-id> --hash <proposalHash>`. Never rename project files yourself.
10. **Eject.** `dit eject <card>`. The engine refuses (`NOT_SAFE_TO_EJECT`) while a job reads the card or until
    every file is verified on the required number of physical drives (default 2). The card is read again before
    answering. Copies made by ingest and by Sync count; files copied by hand do not. `--allow-unverified` exists,
    but only use it when the user explicitly insists after you explained the risk.

## Approval rules (non-negotiable)

- **Claude never approves on its own.** Plans, sync proposals, renames, quarantine deletions/purges, re-plans that move
  files, and migrations are approved only after the user has seen them and said yes explicitly. Then, and only
  then, pass the exact hash you showed (`--hash`). A general "go ahead" given before the plan existed is not
  approval of the plan.
- Destructive or relocating actions (delete → quarantine, move, conflict resolution, migration) are never
  pre-selected by you; list them and let the user pick.
- **Two or more cards attached and the user did not say which?** `dit plan` answers `AMBIGUOUS_SOURCE` with the
  candidates (label, files, cameras, first capture). Ask the user which card(s) — never guess.
- Never pass `--allow-unverified` to eject, and never tell the user a card is safe to format unless its
  health is `safe-to-format`.
- Do not edit files on a card or inside `_DIT/` folders yourself; use the engine.

## Useful commands

```
dit status --pretty                      # overview
dit scan --folder ~/Desktop/Card-Dump    # folder source (read-only)
dit dest add /Volumes/T7 --name "T7 Shield"
dit project create --name "Lisbon" --start 2026-11-02 --zone Europe/Lisbon
dit plan --project Lisbon --pretty
dit approve <plan-id> --hash <planHash>  # only after an explicit yes
dit run <plan-id> --wait --pretty
dit verify Lisbon --wait --pretty
dit report list | dit report <session-id> --pretty
dit history lisbon                       # search past sessions
dit registry drives | dit registry cards
dit server stop
```

Error codes you will meet: `AMBIGUOUS_SOURCE` (ask which card), `PLAN_HASH_MISMATCH` (re-show the plan),
`PLAN_EXPIRED` (re-plan), `PLAN_NOT_APPROVABLE` (blockers), `NOT_SAFE_TO_EJECT`, `SOURCE_WRITE_FORBIDDEN`
(a destination inside a source), `DESTINATION_GONE`, `UNAUTHORIZED` (stale token: restart the engine).
