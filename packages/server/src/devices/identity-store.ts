import type { CardFingerprint, CardId } from '@dit/shared';
import type { CardListingEntry } from './card-fingerprint.js';

/** One generation of a card (a generation ends when the card is reformatted). */
export interface CardGenerationRecord {
  cardId: CardId;
  generation: number;
  fingerprint: CardFingerprint;
  /** Normalized listing at the last sighting; the base for "new files" / "deleted files". */
  listing: CardListingEntry[];
  samplePaths: string[];
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface CardRecord {
  cardId: CardId;
  shortLabel: string | null;
  createdAt: string;
  /** Set when the card was first seen as an identical-content copy of another card. */
  cloneOf: CardId | null;
  /** The highest generation. */
  latest: CardGenerationRecord;
}

/**
 * Persistence of known cards. Synchronous on purpose (the SQLite implementation in phase 4 uses
 * better-sqlite3, which is synchronous).
 */
export interface IdentityStore {
  listCards(): CardRecord[];
  getCard(cardId: CardId): CardRecord | null;
  createCard(card: Omit<CardRecord, 'latest'>, first: CardGenerationRecord): void;
  /** Inserts or replaces generation `(cardId, generation)`; the highest generation is `latest`. */
  putGeneration(gen: CardGenerationRecord): void;
  /** Generations of a card, oldest first. */
  generations(cardId: CardId): CardGenerationRecord[];
  deleteCard(cardId: CardId): void;
}

interface Entry {
  meta: Omit<CardRecord, 'latest'>;
  gens: Map<number, CardGenerationRecord>;
}

const clone = <T>(v: T): T => structuredClone(v);

export function createMemoryIdentityStore(): IdentityStore {
  const cards = new Map<CardId, Entry>();
  const toRecord = (e: Entry): CardRecord => {
    const top = Math.max(...e.gens.keys());
    const latest = e.gens.get(top);
    if (latest === undefined) throw new Error('card without generations');
    return { ...clone(e.meta), latest: clone(latest) };
  };
  return {
    listCards: () => [...cards.values()].map(toRecord),
    getCard(cardId) {
      const e = cards.get(cardId);
      return e === undefined ? null : toRecord(e);
    },
    createCard(card, first) {
      if (cards.has(card.cardId)) throw new Error(`card ${card.cardId} already exists`);
      cards.set(card.cardId, {
        meta: clone(card),
        gens: new Map([[first.generation, clone({ ...first, cardId: card.cardId })]]),
      });
    },
    putGeneration(gen) {
      const e = cards.get(gen.cardId);
      if (e === undefined) throw new Error(`unknown card ${gen.cardId}`);
      e.gens.set(gen.generation, clone(gen));
    },
    generations(cardId) {
      const e = cards.get(cardId);
      return e === undefined
        ? []
        : [...e.gens.values()].sort((a, b) => a.generation - b.generation).map(clone);
    },
    deleteCard(cardId) {
      cards.delete(cardId);
    },
  };
}
