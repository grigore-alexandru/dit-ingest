import type {
  CardId,
  IsoUtc,
  JobState,
  ProjectId,
  SessionId,
  SessionKind,
  SessionRecord,
} from '@dit/shared';
import { DitError } from '../../errors/index.js';
import type { RegistryDatabase } from '../database.js';

interface SessionRow {
  session_id: string;
  kind: string;
  state: string;
  started_at: string;
  ended_at: string | null;
  project_id: string | null;
  card_id: string | null;
  card_generation: number | null;
  note: string | null;
}

const TERMINAL: ReadonlySet<JobState> = new Set(['completed', 'failed', 'cancelled']);

function fromRow(r: SessionRow): SessionRecord {
  return {
    sessionId: r.session_id as SessionId,
    kind: r.kind as SessionKind,
    state: r.state as JobState,
    startedAt: r.started_at as IsoUtc,
    endedAt: r.ended_at as IsoUtc | null,
    projectId: r.project_id as ProjectId | null,
    cardId: r.card_id as CardId | null,
    cardGeneration: r.card_generation,
    note: r.note,
  };
}

/** Sessions table; identical in the drive registries and the catalog. */
export class SessionsRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  start(rec: SessionRecord): void {
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO sessions (session_id, kind, state, started_at, ended_at, project_id, card_id, card_generation, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.sessionId,
          rec.kind,
          rec.state,
          rec.startedAt,
          rec.endedAt,
          rec.projectId,
          rec.cardId,
          rec.cardGeneration,
          rec.note,
        ),
    );
  }

  /** Updates the state; a terminal state (completed/failed/cancelled) also stamps `endedAt`. */
  setState(sessionId: SessionId, state: JobState): SessionRecord {
    return this.#rdb.withBatch(() => {
      const endedAt = TERMINAL.has(state) ? this.#rdb.nowUtcIso() : null;
      const res = this.#rdb.db
        .prepare('UPDATE sessions SET state = ?, ended_at = ? WHERE session_id = ?')
        .run(state, endedAt, sessionId);
      if (res.changes === 0)
        throw new DitError('NOT_FOUND', `Unknown session ${sessionId}`, { sessionId });
      const rec = this.get(sessionId);
      if (rec === null)
        throw new DitError('NOT_FOUND', `Unknown session ${sessionId}`, { sessionId });
      return rec;
    });
  }

  get(sessionId: SessionId): SessionRecord | null {
    const row = this.#rdb.db
      .prepare('SELECT * FROM sessions WHERE session_id = ?')
      .get(sessionId) as SessionRow | undefined;
    return row === undefined ? null : fromRow(row);
  }

  /** Newest first. */
  list(limit = 100): SessionRecord[] {
    const rows = this.#rdb.db
      .prepare('SELECT * FROM sessions ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(limit) as SessionRow[];
    return rows.map(fromRow);
  }
}
