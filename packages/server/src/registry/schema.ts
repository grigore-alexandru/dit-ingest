import { FILE_STATUSES } from '@dit/shared';
import type { Migration } from './database.js';

const STATUS_LIST = FILE_STATUSES.map((s) => `'${s}'`).join(', ');
/** Statuses under which a destination path is taken by a file (or reserved for it). */
export const PATH_HOLDING_STATUSES = [
  'Pending',
  'Copying',
  'Verifying',
  'Verified',
  'Mismatch',
] as const;
const HOLDING_LIST = PATH_HOLDING_STATUSES.map((s) => `'${s}'`).join(', ');

const SESSIONS_DDL = `
CREATE TABLE sessions (
  session_id      TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  state           TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  project_id      TEXT,
  card_id         TEXT,
  card_generation INTEGER,
  note            TEXT
) STRICT;
CREATE INDEX sessions_started ON sessions(started_at);
`;

/** Per-drive registry (`<driveRoot>/_DIT/registry.sqlite`); every path is relative to the drive root. */
export const DRIVE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'drive registry: meta, sessions, files, destinations, card observations',
    up: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
${SESSIONS_DDL}
CREATE TABLE files (
  file_id            INTEGER PRIMARY KEY,
  hash               TEXT NOT NULL CHECK (length(hash) = 32),
  size               INTEGER NOT NULL CHECK (size >= 0),
  original_card_path TEXT NOT NULL,
  original_name      TEXT NOT NULL,
  card_id            TEXT,
  card_generation    INTEGER,
  camera_serial      TEXT,
  original_time      TEXT,
  corrected_time_utc TEXT,
  time_source        TEXT,
  time_confidence    TEXT,
  project_id         TEXT,
  session_id         TEXT REFERENCES sessions(session_id),
  created_at         TEXT NOT NULL
) STRICT;
CREATE INDEX files_hash ON files(hash);
CREATE INDEX files_origin ON files(card_id, card_generation, original_card_path);
CREATE INDEX files_session ON files(session_id);
CREATE TABLE file_destinations (
  file_id      INTEGER NOT NULL REFERENCES files(file_id),
  drive_id     TEXT NOT NULL,
  rel_path     TEXT,
  rel_path_key TEXT,
  status       TEXT NOT NULL CHECK (status IN (${STATUS_LIST})),
  status_at    TEXT NOT NULL,
  verified_at  TEXT,
  PRIMARY KEY (file_id, drive_id)
) STRICT;
CREATE UNIQUE INDEX file_destinations_path ON file_destinations(drive_id, rel_path_key)
  WHERE rel_path_key IS NOT NULL AND status IN (${HOLDING_LIST});
CREATE INDEX file_destinations_status ON file_destinations(drive_id, status);
CREATE TABLE card_observations (
  observation_id INTEGER PRIMARY KEY,
  card_id        TEXT NOT NULL,
  generation     INTEGER NOT NULL,
  session_id     TEXT REFERENCES sessions(session_id),
  observed_at    TEXT NOT NULL,
  recognition    TEXT NOT NULL,
  volume_serial  TEXT,
  label          TEXT,
  capacity_bytes INTEGER NOT NULL,
  listing_hash   TEXT NOT NULL,
  sample_hash    TEXT NOT NULL,
  file_count     INTEGER NOT NULL,
  total_bytes    INTEGER NOT NULL
) STRICT;
CREATE INDEX card_observations_card ON card_observations(card_id, generation);
`,
  },
];

/** Global catalog on the computer: cards + generations, drives, projects + replicas, sessions, hash index. */
export const CATALOG_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'catalog: drives, cards, generations, projects, replicas, sessions, locations',
    up: `
CREATE TABLE drives (
  drive_id          TEXT PRIMARY KEY,
  volume_uuid       TEXT,
  name              TEXT NOT NULL,
  physical_disk_key TEXT,
  is_network        INTEGER NOT NULL CHECK (is_network IN (0, 1)),
  created_at        TEXT NOT NULL,
  last_seen_at      TEXT NOT NULL
) STRICT;
CREATE INDEX drives_volume_uuid ON drives(volume_uuid);
CREATE INDEX drives_physical ON drives(physical_disk_key);
CREATE TABLE cards (
  card_id       TEXT PRIMARY KEY,
  short_label   TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
) STRICT;
CREATE TABLE card_generations (
  card_id        TEXT NOT NULL REFERENCES cards(card_id),
  generation     INTEGER NOT NULL CHECK (generation >= 1),
  volume_serial  TEXT,
  label          TEXT,
  capacity_bytes INTEGER NOT NULL,
  listing_hash   TEXT NOT NULL,
  sample_hash    TEXT NOT NULL,
  file_count     INTEGER NOT NULL,
  total_bytes    INTEGER NOT NULL,
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  PRIMARY KEY (card_id, generation)
) STRICT;
CREATE INDEX card_generations_serial ON card_generations(volume_serial);
CREATE INDEX card_generations_listing ON card_generations(listing_hash);
CREATE INDEX card_generations_sample ON card_generations(sample_hash);
CREATE INDEX card_generations_label ON card_generations(label, capacity_bytes);
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  template   TEXT NOT NULL CHECK (template IN ('trip', 'event', 'project')),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE project_replicas (
  project_id   TEXT NOT NULL REFERENCES projects(project_id),
  drive_id     TEXT NOT NULL REFERENCES drives(drive_id),
  rel_path     TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('master', 'backup')),
  status       TEXT NOT NULL CHECK (status IN ('in-sync', 'behind', 'divergent', 'missing')),
  last_sync_at TEXT,
  PRIMARY KEY (project_id, drive_id)
) STRICT;
CREATE INDEX project_replicas_drive ON project_replicas(drive_id);
${SESSIONS_DDL}
CREATE TABLE locations (
  hash         TEXT NOT NULL CHECK (length(hash) = 32),
  size         INTEGER NOT NULL CHECK (size >= 0),
  drive_id     TEXT NOT NULL REFERENCES drives(drive_id),
  rel_path     TEXT NOT NULL,
  rel_path_key TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN (${STATUS_LIST})),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (drive_id, rel_path_key)
) STRICT;
CREATE INDEX locations_hash ON locations(hash);
`,
  },
];
