export { approve, assertApproved, contentHash, type Approvable } from './approval.js';
export type { CopyItem, CopyPlanInput, CopyRunResult, RunCopy, VerifiedRecord } from './fs-ops.js';
export { diffThreeWay, replicaStatusOf } from './diff.js';
export {
  proposeSync,
  routineActionIds,
  syncApprovable,
  type PreparedSync,
  type ProposeSyncInput,
} from './propose.js';
export { executeSync, VERSIONS_DIR, type ExecuteSyncDeps } from './execute.js';
export {
  QUARANTINE_DIR,
  QUARANTINE_RETENTION_DAYS,
  listQuarantine,
  proposePurge,
  purgeApprovable,
  purgeQuarantine,
  quarantineFile,
  type PurgeProposal,
} from './quarantine.js';
export {
  DEFAULT_EXCLUSIONS,
  RESOLVE_GENERATED,
  locateProject,
  readProjectId,
  type SyncExclusions,
  type SyncSideInput,
} from './state.js';
export {
  RESOLVE_RELINK_WARNING,
  executeReplan,
  previewReplan,
  replanApprovable,
} from './replan.js';
export {
  executeRepairs,
  finalizeMigration,
  migrateProject,
  migrationApprovable,
  repairApprovable,
  type MigrationResult,
} from './migration.js';
export {
  RENAME_ACTION,
  executeRename,
  proposeRename,
  renameApprovable,
  type RenameDeps,
  type RenameItem,
  type RenameProposal,
  type RenameResult,
} from './rename.js';
