import type { CardFingerprint } from './card.js';
import type { CardId, DriveId, IsoUtc } from './ids.js';

/** A card as remembered by the identity store: its latest generation and that generation's fingerprint. */
export interface StoredCard {
  cardId: CardId;
  generation: number; // 1-based; a reformat confirmed as the same physical card starts a new generation
  fingerprint: CardFingerprint;
  shortLabel: string | null; // e.g. "CARD-07"
  firstSeenAt: IsoUtc;
  lastSeenAt: IsoUtc;
}

/** A destination drive as remembered by the identity store (identity = drive.json driveId). */
export interface StoredDrive {
  driveId: DriveId;
  volumeUuid: string | null;
  name: string;
  physicalDiskKey: string | null; // same value => same physical drive
  isNetwork: boolean;
  createdAt: IsoUtc;
  lastSeenAt: IsoUtc;
}

/**
 * Persistence used by card/drive identity. The registry implements it on the global catalog;
 * tests may use an in-memory implementation.
 */
export interface IdentityStore {
  /**
   * Candidate cards whose fingerprint (any generation) shares a signal with `fp`: equal non-null
   * volume serial, equal listing hash, equal sample hash, or equal label + capacity.
   * Each card appears once, with its latest generation; most recently seen first.
   */
  findCardsByFingerprint(fp: CardFingerprint): Promise<StoredCard[]>;
  /** Inserts or updates the card and the fingerprint of `card.generation`. */
  saveCard(card: StoredCard): Promise<void>;
  /** Starts generation max+1 for a known card (NOT_FOUND otherwise) and returns the updated card. */
  newGeneration(cardId: CardId, fingerprint: CardFingerprint, seenAt: IsoUtc): Promise<StoredCard>;
  getDrive(driveId: DriveId): Promise<StoredDrive | null>;
  saveDrive(drive: StoredDrive): Promise<void>;
}
