/** Session report data model (spec "Status, raport și notificări"). Plain JSON-serializable data. */

export type ReportStatus = 'green' | 'yellow' | 'red';

/** Mutually exclusive outcome of one file found on the card. */
export type FileOutcomeStatus =
  | 'copied'
  | 'alreadyPresent'
  | 'duplicate'
  | 'excluded'
  | 'failed'
  | 'unreadable';

export interface ReportDecisionEvent {
  kind: 'decision' | 'problem' | 'repair';
  subject: string;
  decision: string;
  reason: string;
  data?: Record<string, unknown>;
  atUtc: string;
}

export interface ReportSessionMeta {
  sessionId: string;
  projectName: string;
  startedAtUtc: string;
  finishedAtUtc: string;
  appVersion?: string;
}

export interface ReportSource {
  id: string;
  cardLabel: string;
  serial: string;
  capacityBytes: number;
  generation: number;
  reader: string;
  /** Files found on the card by the scan; the accounting total. */
  totalFiles: number;
}

export interface ReportDestination {
  id: string;
  drive: string;
  fileSystem: string;
  freeBeforeBytes: number;
  freeAfterBytes: number;
}

export interface ReportFileOutcome {
  sourceId: string;
  path: string;
  status: FileOutcomeStatus;
  bytes: number;
  /** Expected for duplicate / excluded / failed / unreadable. */
  reason?: string;
}

export interface ReportRetry {
  path: string;
  attempts: number;
  outcome: 'succeeded' | 'failed';
  reason?: string;
}

export interface ReportTimeCorrection {
  camera: string;
  offsetSeconds: number;
  /** Where the offset came from (e.g. "user", "gps", "profile"). */
  source: string;
}

export interface ReportVerification {
  /** E.g. "post-copy", "cold", "re-read". */
  level: string;
  result: 'pass' | 'fail' | 'skipped';
  filesChecked: number;
  filesFailed: number;
  note?: string;
}

export interface ReportIntegrity {
  hashAlgorithm: string;
  /** File names of the MHL generations that reference this session. */
  mhlFiles: string[];
  verifications: ReportVerification[];
}

export interface ReportDriveTiming {
  destinationId: string;
  bytes: number;
  durationMs: number;
}

export interface ReportInput {
  session: ReportSessionMeta;
  sources: ReportSource[];
  destinations: ReportDestination[];
  files: ReportFileOutcome[];
  retries: ReportRetry[];
  timeCorrections: ReportTimeCorrection[];
  integrity: ReportIntegrity;
  timings: ReportDriveTiming[];
  events: ReportDecisionEvent[];
}

export interface ReportSummaryRow {
  count: number;
  bytes: number;
}

export interface ReportAccounting {
  total: number;
  copied: number;
  alreadyPresent: number;
  duplicates: number;
  excluded: number;
  failed: number;
  unreadable: number;
  sum: number;
  closes: boolean;
}

export interface ReportDriveSpeed extends ReportDriveTiming {
  drive: string;
  avgBytesPerSecond: number;
}

export interface ReportNarrativeParagraph {
  kind: 'decision' | 'problem' | 'repair';
  text: string;
}

export interface SessionReport {
  schemaVersion: 1;
  status: ReportStatus;
  /** Why the status is not green; empty when green. */
  statusReasons: string[];
  session: ReportSessionMeta;
  sources: ReportSource[];
  destinations: (ReportDestination & { usedBytes: number })[];
  summary: {
    copied: ReportSummaryRow;
    alreadyPresent: ReportSummaryRow;
    duplicates: ReportSummaryRow;
    excluded: ReportSummaryRow;
    failed: ReportSummaryRow;
    unreadable: ReportSummaryRow;
    retries: number;
  };
  exclusions: { path: string; reason: string }[];
  problemFiles: { path: string; status: 'failed' | 'unreadable'; reason: string }[];
  retries: ReportRetry[];
  accounting: ReportAccounting;
  timeCorrections: ReportTimeCorrection[];
  integrity: ReportIntegrity;
  timings: {
    startedAtUtc: string;
    finishedAtUtc: string;
    durationMs: number;
    perDrive: ReportDriveSpeed[];
  };
  events: ReportDecisionEvent[];
  /** Deterministic text built only from `events`. */
  narrative: ReportNarrativeParagraph[];
  /** Optional text written by Claude, attached after the fact. */
  claudeNarrative?: string;
}
