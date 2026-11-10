export type MhlAction = 'original' | 'verified' | 'failed';
export type MhlProcess = 'transfer' | 'in-place';

/** Guard injected by the caller (never write to a source/card); called before every write. */
export interface WriteGuard {
  assertWritable(absPath: string): void;
}

export interface MhlEntry {
  /** Relative to the project root; '/' separators. Resolved to the exact on-disk form on write. */
  relPath: string;
  sizeBytes: number;
  mtimeUtc: Date | string;
  /** 32 lowercase hex characters. */
  xxh128: string;
  action: MhlAction;
  hashDateUtc: Date | string;
  /** Only for renames/moves inside the project; written verbatim (the old path no longer exists). */
  previousPath?: string;
}

export interface MhlCreator {
  tool: string;
  version: string;
  hostname: string;
}

export interface WriteGenerationInput {
  projectRoot: string;
  entries: MhlEntry[];
  creator: MhlCreator;
  process: MhlProcess;
  /** Extra ignore patterns; merged with the defaults and with the previous generation's patterns. */
  ignore: string[];
  nowUtc: Date | string;
  guard: WriteGuard;
  comment?: string;
}

export interface WriteGenerationResult {
  sequenceNr: number;
  fileName: string;
  manifestPath: string;
  chainPath: string;
  c4: string;
}

export interface ParsedEntry {
  path: string;
  size?: number;
  lastModified?: string;
  xxh128?: string;
  action?: MhlAction;
  hashDate?: string;
  previousPath?: string;
}

export interface ParsedGeneration {
  sequenceNr: number;
  fileName: string;
  creationDate: string;
  hostname: string;
  tool: string;
  toolVersion?: string;
  process: string;
  ignore: string[];
  entries: ParsedEntry[];
}

export interface ChainProblem {
  kind: 'missing-manifest' | 'c4-mismatch' | 'unchained-manifest' | 'sequence-gap';
  fileName: string;
  detail?: string;
}

export interface MhlHistory {
  generations: ParsedGeneration[];
  chain: { present: boolean; ok: boolean; problems: ChainProblem[] };
  /** Next generation number: max(chain, files on disk) + 1. */
  nextSequenceNr: number;
  /** relPath -> latest known hash/action (renames followed via previousPath). */
  latestHashes(): Map<string, { xxh128: string; action: MhlAction }>;
}

export const DEFAULT_IGNORE = ['.DS_Store', 'ascmhl', 'ascmhl/', '_DIT'] as const;
export const ASCMHL_DIR = 'ascmhl';
export const CHAIN_FILE = 'ascmhl_chain.xml';
