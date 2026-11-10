import fs from 'node:fs';
import nodePath from 'node:path';
import type { JobState } from '@dit/shared';
import { DitError } from '../errors/index.js';
import type { VerifiedRecord, WriteGuard } from './types.js';

/**
 * One line per step, appended before the next step starts (spec "Cum se copiază un singur fișier");
 * fsync'd at durable-batch boundaries and on state changes.
 */
export type JournalRecord =
  | {
      t: 'job';
      jobId: string;
      planId: string;
      planHash: string;
      sessionId: string;
      destinations: { destinationId: string; root: string }[];
      at: string;
    }
  | { t: 'state'; jobId: string; state: JobState; reason?: string; at: string }
  | { t: 'part'; jobId: string; itemId: string; destinationId: string; part: string }
  | { t: 'part-removed'; jobId: string; part: string }
  | {
      t: 'copied';
      jobId: string;
      itemId: string;
      destinationId: string;
      xxh128: string;
      sizeBytes: number;
    }
  | { t: 'verified'; jobId: string; itemId: string; destinationId: string; xxh128: string }
  /** Written before each rename attempt: `final` is the candidate name, `record` what will be committed. */
  | ({ t: 'rename' } & RenameInfo)
  /** The rename succeeded (or the final name already held an identical file: `part` is then removed). */
  | ({ t: 'renamed' } & RenameInfo)
  | {
      t: 'failed';
      jobId: string;
      itemId: string;
      destinationId: string;
      status: string;
      code: string;
    }
  | { t: 'committed'; jobId: string; keys: [string, string][] }
  /** A final-named file of ours failed re-verification and was turned back into a temp file and removed. */
  | { t: 'demoted'; jobId: string; final: string }
  | { t: 'recovered'; at: string }
  /** Keys (itemId, destinationId) already written into an MHL generation of this session. */
  | {
      t: 'mhl';
      jobId: string;
      destinationId: string;
      projectRoot: string;
      manifestPath: string;
      keys: [string, string][];
    };

export interface RenameInfo {
  jobId: string;
  part: string;
  final: string;
  destRoot: string;
  /** Project folder relative to the destination root (for the MHL generation). */
  projectRelRoot: string;
  /** Source mtime, restored on the final file and written to the MHL. */
  mtimeMs: number;
  record: VerifiedRecord;
}

export const recordKey = (itemId: string, destinationId: string): string =>
  `${itemId}\u0000${destinationId}`;

export function journalPath(dir: string, sessionId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId.startsWith('.')) {
    throw new DitError('INVALID_INPUT', 'sessionId is not a safe file name', { sessionId });
  }
  return nodePath.join(dir, `${sessionId}.jsonl`);
}

export class Journal {
  readonly path: string;
  private fd: number | undefined;

  constructor(dir: string, sessionId: string, guard: WriteGuard) {
    this.path = journalPath(dir, sessionId);
    guard.assertWritable(dir);
    guard.assertWritable(this.path);
    fs.mkdirSync(dir, { recursive: true });
    this.fd = fs.openSync(this.path, 'a');
    // A crash may have left a torn last line: start ours on a fresh line.
    const size = fs.fstatSync(this.fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      const rfd = fs.openSync(this.path, 'r');
      try {
        fs.readSync(rfd, last, 0, 1, size - 1);
      } finally {
        fs.closeSync(rfd);
      }
      if (last[0] !== 0x0a) fs.writeSync(this.fd, '\n');
    }
  }

  /** Synchronous append so the line is in the file before the next step runs. */
  append(rec: JournalRecord): void {
    if (this.fd === undefined)
      throw new DitError('INTERNAL', 'journal is closed', { path: this.path });
    fs.writeSync(this.fd, `${JSON.stringify(rec)}\n`);
  }

  sync(): void {
    if (this.fd !== undefined) fs.fsyncSync(this.fd);
  }

  close(): void {
    if (this.fd === undefined) return;
    fs.fsyncSync(this.fd);
    fs.closeSync(this.fd);
    this.fd = undefined;
  }
}

/** Parses a journal; a torn (partially written) last line from a crash is ignored. */
export function readJournal(path: string): JournalRecord[] {
  const text = fs.readFileSync(path, 'utf8');
  const lines = text.split('\n');
  const out: JournalRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as JournalRecord);
    } catch (e) {
      const isLast = lines.slice(i + 1).every((l) => l.trim() === '');
      if (!isLast)
        throw new DitError('INTERNAL', 'corrupt journal line', { path, line: i + 1 }, { cause: e });
    }
  }
  return out;
}

export function listJournals(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.jsonl') && !n.startsWith('.'))
    .map((n) => nodePath.join(dir, n));
}
