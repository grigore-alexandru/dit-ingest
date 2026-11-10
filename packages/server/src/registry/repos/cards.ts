import type { CardFingerprint, CardId, IsoUtc, StoredCard } from '@dit/shared';
import { DitError } from '../../errors/index.js';
import type { RegistryDatabase } from '../database.js';

interface CardJoinRow {
  card_id: string;
  short_label: string | null;
  first_seen_at: string;
  last_seen_at: string;
  generation: number;
  volume_serial: string | null;
  label: string | null;
  capacity_bytes: number;
  listing_hash: string;
  sample_hash: string;
  file_count: number;
  total_bytes: number;
}

export interface CardGeneration {
  generation: number;
  fingerprint: CardFingerprint;
  firstSeenAt: IsoUtc;
  lastSeenAt: IsoUtc;
}

function fingerprintOf(r: Omit<CardJoinRow, 'card_id' | 'short_label'>): CardFingerprint {
  return {
    volumeSerial: r.volume_serial,
    label: r.label,
    capacityBytes: r.capacity_bytes,
    listingHash: r.listing_hash,
    sampleHash: r.sample_hash,
    fileCount: r.file_count,
    totalBytes: r.total_bytes,
  };
}

function fromRow(r: CardJoinRow): StoredCard {
  return {
    cardId: r.card_id as CardId,
    generation: r.generation,
    fingerprint: fingerprintOf(r),
    shortLabel: r.short_label,
    firstSeenAt: r.first_seen_at as IsoUtc,
    lastSeenAt: r.last_seen_at as IsoUtc,
  };
}

/** Card joined with its latest generation. */
const LATEST_SQL = `
SELECT c.card_id, c.short_label, c.first_seen_at, c.last_seen_at, g.generation, g.volume_serial, g.label,
       g.capacity_bytes, g.listing_hash, g.sample_hash, g.file_count, g.total_bytes
FROM cards c
JOIN card_generations g ON g.card_id = c.card_id
 AND g.generation = (SELECT MAX(generation) FROM card_generations WHERE card_id = c.card_id)`;

/** Cards and their generations in the global catalog. */
export class CardsRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  /** Upserts the card and the fingerprint of `card.generation`. */
  save(card: StoredCard): void {
    if (!Number.isInteger(card.generation) || card.generation < 1) {
      throw new DitError('INVALID_INPUT', `Invalid card generation ${String(card.generation)}`, {
        cardId: card.cardId,
      });
    }
    const fp = card.fingerprint;
    this.#rdb.withBatch(() => {
      this.#rdb.db
        .prepare(
          `INSERT INTO cards (card_id, short_label, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (card_id) DO UPDATE SET short_label = excluded.short_label, last_seen_at = excluded.last_seen_at`,
        )
        .run(card.cardId, card.shortLabel, card.firstSeenAt, card.lastSeenAt);
      this.#rdb.db
        .prepare(
          `INSERT INTO card_generations (card_id, generation, volume_serial, label, capacity_bytes, listing_hash,
             sample_hash, file_count, total_bytes, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (card_id, generation) DO UPDATE SET volume_serial = excluded.volume_serial,
             label = excluded.label, capacity_bytes = excluded.capacity_bytes, listing_hash = excluded.listing_hash,
             sample_hash = excluded.sample_hash, file_count = excluded.file_count, total_bytes = excluded.total_bytes,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(
          card.cardId,
          card.generation,
          fp.volumeSerial,
          fp.label,
          fp.capacityBytes,
          fp.listingHash,
          fp.sampleHash,
          fp.fileCount,
          fp.totalBytes,
          card.generation === 1 ? card.firstSeenAt : card.lastSeenAt,
          card.lastSeenAt,
        );
    });
  }

  /** Starts generation max+1 for a known card (a reformat confirmed as the same physical card). */
  newGeneration(cardId: CardId, fingerprint: CardFingerprint, seenAt: IsoUtc): StoredCard {
    return this.#rdb.withBatch(() => {
      const current = this.get(cardId);
      if (current === null) throw new DitError('NOT_FOUND', `Unknown card ${cardId}`, { cardId });
      const next: StoredCard = {
        ...current,
        generation: current.generation + 1,
        fingerprint,
        lastSeenAt: seenAt,
      };
      this.save(next);
      return next;
    });
  }

  get(cardId: CardId): StoredCard | null {
    const row = this.#rdb.db.prepare(`${LATEST_SQL} WHERE c.card_id = ?`).get(cardId) as
      CardJoinRow | undefined;
    return row === undefined ? null : fromRow(row);
  }

  list(): StoredCard[] {
    return (
      this.#rdb.db.prepare(`${LATEST_SQL} ORDER BY c.last_seen_at DESC`).all() as CardJoinRow[]
    ).map(fromRow);
  }

  generations(cardId: CardId): CardGeneration[] {
    const rows = this.#rdb.db
      .prepare('SELECT * FROM card_generations WHERE card_id = ? ORDER BY generation')
      .all(cardId) as Omit<CardJoinRow, 'card_id' | 'short_label'>[];
    return rows.map((r) => ({
      generation: r.generation,
      fingerprint: fingerprintOf(r),
      firstSeenAt: r.first_seen_at as IsoUtc,
      lastSeenAt: r.last_seen_at as IsoUtc,
    }));
  }

  /**
   * Candidates sharing any signal with `fp` in any generation: equal non-null serial, listing hash,
   * sample hash, or label + capacity. One entry per card (latest generation), most recently seen first.
   */
  findByFingerprint(fp: CardFingerprint): StoredCard[] {
    const rows = this.#rdb.db
      .prepare(
        `${LATEST_SQL}
         WHERE c.card_id IN (
           SELECT card_id FROM card_generations
           WHERE (volume_serial IS NOT NULL AND volume_serial = ?)
              OR listing_hash = ?
              OR sample_hash = ?
              OR (label IS ? AND capacity_bytes = ?))
         ORDER BY c.last_seen_at DESC, c.card_id`,
      )
      .all(
        fp.volumeSerial,
        fp.listingHash,
        fp.sampleHash,
        fp.label,
        fp.capacityBytes,
      ) as CardJoinRow[];
    return rows.map(fromRow);
  }

  setShortLabel(cardId: CardId, shortLabel: string | null): void {
    this.#rdb.withBatch(() => {
      const res = this.#rdb.db
        .prepare('UPDATE cards SET short_label = ? WHERE card_id = ?')
        .run(shortLabel, cardId);
      if (res.changes === 0) throw new DitError('NOT_FOUND', `Unknown card ${cardId}`, { cardId });
    });
  }
}
