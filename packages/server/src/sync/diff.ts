import type {
  DriveId,
  FileHash,
  FileObservation,
  ReplicaStatus,
  SyncAction,
  SyncActionKind,
} from '@dit/shared';
import type { KnownFile, ScannedFile } from './state.js';

export interface DiffInput {
  masterId: DriveId;
  replicaId: DriveId;
  master: Map<string, ScannedFile>;
  replica: Map<string, ScannedFile>;
  base: Map<string, { relPath: string; hash: FileHash }>;
  /** Each side's own size+mtime at the base (corruption = hash changed while size+mtime did not). */
  masterKnown: Map<string, KnownFile>;
  replicaKnown: Map<string, KnownFile>;
  /** Hashes the replica's registry records as Verified (project-relative keys). */
  replicaRegistry: Map<string, FileHash>;
  /** Keys deferred on either side: no action this round. */
  deferred: Set<string>;
}

const obs = (f: ScannedFile | undefined): FileObservation | null =>
  f ? { relPath: f.relPath, hash: f.hash, sizeBytes: f.sizeBytes, mtimeMs: f.mtimeMs } : null;

const corrupt = (f: ScannedFile, k: KnownFile | undefined): boolean =>
  k?.sizeBytes === f.sizeBytes && k.mtimeMs === f.mtimeMs && k.hash !== f.hash;
/** Pure three-way classification (base, master now, replica now) into proposed actions. */
export function diffThreeWay(d: DiffInput): SyncAction[] {
  const actions: SyncAction[] = [];
  const add = (
    kind: SyncActionKind,
    from: 'M' | 'R',
    relPath: string,
    src: ScannedFile | undefined,
    dst: ScannedFile | undefined,
    requiresApproval: boolean,
    reason: string,
    previousRelPath: string | null = null,
  ): void => {
    actions.push({
      actionId: '',
      kind,
      fromDriveId: from === 'M' ? d.masterId : d.replicaId,
      toDriveId: from === 'M' ? d.replicaId : d.masterId,
      relPath,
      previousRelPath,
      source: obs(src),
      target: obs(dst),
      requiresApproval,
      reason,
    });
  };

  const keys = new Set([...d.master.keys(), ...d.replica.keys(), ...d.base.keys()]);
  for (const k of d.deferred) keys.delete(k);
  const handled = new Set<string>();

  // Moves/renames: same hash, new path on one side, old path gone on that side but intact on the other.
  for (const [X, Y, from] of [
    [d.master, d.replica, 'M'],
    [d.replica, d.master, 'R'],
  ] as const) {
    const removed = new Map<string, string[]>();
    for (const k of keys) {
      const b = d.base.get(k);
      const y = Y.get(k);
      if (b && !X.has(k) && y?.hash === b.hash)
        removed.set(b.hash, [...(removed.get(b.hash) ?? []), k]);
    }
    for (const k of keys) {
      const x = X.get(k);
      if (!x || Y.has(k) || handled.has(k) || d.base.get(k)?.hash === x.hash) continue;
      const olds = removed.get(x.hash);
      const old = olds?.shift();
      if (old === undefined) continue;
      handled.add(k).add(old);
      add(
        'move',
        from,
        x.relPath,
        x,
        Y.get(old),
        from === 'R',
        'moved/renamed (same hash): moved, not recopied',
        Y.get(old)?.relPath ?? null,
      );
    }
  }

  for (const k of keys) {
    if (handled.has(k)) continue;
    const m = d.master.get(k);
    const r = d.replica.get(k);
    const b = d.base.get(k);
    if (m && m.hash === r?.hash) continue;
    if (m && !r) {
      if (!b && d.replicaRegistry.get(k) !== m.hash)
        add('copy-new', 'M', m.relPath, m, undefined, false, 'new on master');
      else
        add(
          'restore-missing',
          'M',
          m.relPath,
          m,
          undefined,
          true,
          'missing on replica (in its registry or last sync): restore',
        );
    } else if (!m && r) {
      if (!b) add('copy-new', 'R', r.relPath, r, undefined, true, 'new on replica');
      else if (r.hash === b.hash)
        add(
          'delete',
          'M',
          r.relPath,
          undefined,
          r,
          true,
          'deleted on master: quarantine on replica too?',
        );
      else
        add(
          'conflict',
          'M',
          r.relPath,
          undefined,
          r,
          true,
          'deleted on master, modified on replica',
        );
    } else if (m && r) {
      if (!b || (b.hash !== m.hash && b.hash !== r.hash)) {
        add('conflict', 'M', m.relPath, m, r, true, 'modified differently on both');
      } else if (b.hash === m.hash) {
        if (corrupt(r, d.replicaKnown.get(k)))
          add(
            'restore-corrupt',
            'M',
            m.relPath,
            m,
            r,
            true,
            'corrupt on replica (hash changed, size/mtime did not)',
          );
        else add('copy-modified', 'R', r.relPath, r, m, true, 'modified on replica');
      } else if (corrupt(m, d.masterKnown.get(k))) {
        add(
          'restore-corrupt',
          'R',
          r.relPath,
          r,
          m,
          true,
          'corrupt on master (hash changed, size/mtime did not)',
        );
      } else {
        add(
          'copy-modified',
          'M',
          m.relPath,
          m,
          r,
          false,
          'modified on master: old version kept in _DIT/Versions',
        );
      }
    }
  }
  actions.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return actions;
}

/** in-sync: nothing to do; behind: only master → replica changes; divergent: replica has its own changes or conflicts. */
export function replicaStatusOf(actions: SyncAction[], masterId: DriveId): ReplicaStatus {
  if (actions.length === 0) return 'in-sync';
  const behind = actions.every(
    (a) => a.kind !== 'conflict' && (a.fromDriveId === masterId || a.kind === 'rename-project'),
  );
  return behind ? 'behind' : 'divergent';
}
