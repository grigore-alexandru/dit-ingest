import type {
  DriveId,
  IsoUtc,
  ProjectId,
  ProjectRecord,
  ProjectReplica,
  ReplicaRole,
  ReplicaStatus,
  TemplateKind,
} from '@dit/shared';
import { DitError } from '../../errors/index.js';
import type { RegistryDatabase } from '../database.js';
import { toRegistryPath } from '../paths.js';

interface ProjectRow {
  project_id: string;
  name: string;
  template: string;
  created_at: string;
}
interface ReplicaRow {
  project_id: string;
  drive_id: string;
  rel_path: string;
  role: string;
  status: string;
  last_sync_at: string | null;
}

function projectFromRow(r: ProjectRow): ProjectRecord {
  return {
    projectId: r.project_id as ProjectId,
    name: r.name,
    template: r.template as TemplateKind,
    createdAt: r.created_at as IsoUtc,
  };
}
function replicaFromRow(r: ReplicaRow): ProjectReplica {
  return {
    projectId: r.project_id as ProjectId,
    driveId: r.drive_id as DriveId,
    relPath: r.rel_path,
    role: r.role as ReplicaRole,
    status: r.status as ReplicaStatus,
    lastSyncAt: r.last_sync_at as IsoUtc | null,
  };
}

/** Projects and their replicas (one per drive) in the global catalog. */
export class ProjectsRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  save(p: ProjectRecord): void {
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO projects (project_id, name, template, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id) DO UPDATE SET name = excluded.name, template = excluded.template`,
        )
        .run(p.projectId, p.name.normalize('NFC'), p.template, p.createdAt),
    );
  }

  get(projectId: ProjectId): ProjectRecord | null {
    const row = this.#rdb.db
      .prepare('SELECT * FROM projects WHERE project_id = ?')
      .get(projectId) as ProjectRow | undefined;
    return row === undefined ? null : projectFromRow(row);
  }

  list(): ProjectRecord[] {
    return (
      this.#rdb.db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as ProjectRow[]
    ).map(projectFromRow);
  }

  saveReplica(r: ProjectReplica): void {
    const relPath = toRegistryPath(r.relPath);
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO project_replicas (project_id, drive_id, rel_path, role, status, last_sync_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (project_id, drive_id) DO UPDATE SET rel_path = excluded.rel_path, role = excluded.role,
             status = excluded.status, last_sync_at = excluded.last_sync_at`,
        )
        .run(r.projectId, r.driveId, relPath, r.role, r.status, r.lastSyncAt),
    );
  }

  setReplicaStatus(
    projectId: ProjectId,
    driveId: DriveId,
    status: ReplicaStatus,
    lastSyncAt?: IsoUtc,
  ): void {
    this.#rdb.withBatch(() => {
      const res =
        lastSyncAt === undefined
          ? this.#rdb.db
              .prepare(
                'UPDATE project_replicas SET status = ? WHERE project_id = ? AND drive_id = ?',
              )
              .run(status, projectId, driveId)
          : this.#rdb.db
              .prepare(
                'UPDATE project_replicas SET status = ?, last_sync_at = ? WHERE project_id = ? AND drive_id = ?',
              )
              .run(status, lastSyncAt, projectId, driveId);
      if (res.changes === 0) {
        throw new DitError('NOT_FOUND', 'Unknown project replica', { projectId, driveId });
      }
    });
  }

  listReplicas(projectId: ProjectId): ProjectReplica[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM project_replicas WHERE project_id = ? ORDER BY role DESC, drive_id')
        .all(projectId) as ReplicaRow[]
    ).map(replicaFromRow);
  }

  listReplicasByDrive(driveId: DriveId): ProjectReplica[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM project_replicas WHERE drive_id = ? ORDER BY project_id')
        .all(driveId) as ReplicaRow[]
    ).map(replicaFromRow);
  }
}
