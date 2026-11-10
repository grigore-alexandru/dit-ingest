import type { CardId } from './ids.js';
import type { CardRecognition } from './status.js';

export interface CardFingerprint {
  volumeSerial: string | null;
  label: string | null;
  capacityBytes: number;
  listingHash: string; // xxh128 over sorted "relPath\tsize\tmtimeMs\n" lines (NFC, '/' separators)
  sampleHash: string; // xxh128 over first 1 MiB of the first 8 media files in listing order
  fileCount: number;
  totalBytes: number;
}
export interface CardIdentity {
  cardId: CardId;
  generation: number;
  recognition: CardRecognition;
  shortLabel: string | null; // e.g. "CARD-07"
}
