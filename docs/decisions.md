# Decisions log

Every judgment call made while building DIT Ingest: what, why, alternatives considered.

| # | Date | Decision | Why | Alternatives |
| --- | --- | --- | --- | --- |
| D1 | 2026-11-09 | Spec copied to `docs/spec/dit-ingest-spec.md`; real samples moved to `fixtures/samples/` (gitignored, local only). | User approved. Samples are 4 GB of real ARW files; they must never enter git. | Commit a few samples (rejected: size, privacy). |
| D2 | 2026-11-09 | Real samples cover only Sony A6400 (`ILCE-6400`) ARW stills. All video/audio time profiles are built from synthetic fixtures and reported as unverified. | User has no video samples available. | Block until samples arrive (rejected by user). |
| D3 | 2026-11-09 | Work within ~8.5 GB free disk: pnpm (hard-linked store shared by worktrees), max ~4 parallel worktrees, card images ≤ 2 GB, deleted after each gate; 128 GB estimates extrapolated from measured throughput. | User chose to run on the current disk. | Ask user to free space (rejected by user). |
| D4 | 2026-11-09 | Private GitHub repo `dit-ingest` for the macOS + Windows CI matrix; samples never pushed. | User approved. Only way to verify Windows. | Leave Windows unverified. |
| D5 | 2026-11-09 | Pre-start footage: Inbox items pre-assigned to `Day 00 - DD.MM.YYYY` (one folder per distinct date), accepted with one click; after the optional end date → normal Inbox. | Resolves spec contradiction (Day 00 vs "outside interval blocks approval") on the safer side: nothing is filed without the user seeing it. | Auto-file into Day 00 silently; single Day 00 folder. |
| D6 | 2026-11-09 | Testing cadence: every task ships focused unit tests and must pass build/typecheck/lint/tests before merge; Gate A / Gate B functional suites still run as specified. | User's later instruction asks for testing on each agent's work; adds redundancy without removing the gates. | Tests only at gates (original prompt). |
