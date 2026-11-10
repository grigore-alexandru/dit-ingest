import type { CardId, CardObservation, CardRecognition, IsoUtc, SessionId } from '@dit/shared';
import type { RegistryDatabase } from '../database.js';

interface ObservationRow {
  card_id: string;
  generation: number;
  session_id: string | null;
  observed_at: string;
  recognition: string;
  volume_serial: string | null;
  label: string | null;
  capacity_bytes: number;
  listing_hash: string;
  sample_hash: string;
  file_count: number;
  total_bytes: number;
}

function fromRow(r: ObservationRow): CardObservation {
  return {
    cardId: r.card_id as CardId,
    generation: r.generation,
    sessionId: r.session_id as SessionId | null,
    observedAt: r.observed_at as IsoUtc,
    recognition: r.recognition as CardRecognition,
    fingerprint: {
      volumeSerial: r.volume_serial,
      label: r.label,
      capacityBytes: r.capacity_bytes,
      listingHash: r.listing_hash,
      sampleHash: r.sample_hash,
      fileCount: r.file_count,
      totalBytes: r.total_bytes,
    },
  };
}

/** Cards seen while ingesting to this drive (history that travels with the drive). */
export class CardObservationsRepo {
  readonly #rdb: RegistryDatabase;

  constructor(rdb: RegistryDatabase) {
    this.#rdb = rdb;
  }

  add(obs: CardObservation): void {
    const fp = obs.fingerprint;
    this.#rdb.withBatch(() =>
      this.#rdb.db
        .prepare(
          `INSERT INTO card_observations (card_id, generation, session_id, observed_at, recognition, volume_serial, label,
             capacity_bytes, listing_hash, sample_hash, file_count, total_bytes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          obs.cardId,
          obs.generation,
          obs.sessionId,
          obs.observedAt,
          obs.recognition,
          fp.volumeSerial,
          fp.label,
          fp.capacityBytes,
          fp.listingHash,
          fp.sampleHash,
          fp.fileCount,
          fp.totalBytes,
        ),
    );
  }

  listByCard(cardId: CardId): CardObservation[] {
    return (
      this.#rdb.db
        .prepare(
          'SELECT * FROM card_observations WHERE card_id = ? ORDER BY observed_at, observation_id',
        )
        .all(cardId) as ObservationRow[]
    ).map(fromRow);
  }

  listBySession(sessionId: SessionId): CardObservation[] {
    return (
      this.#rdb.db
        .prepare('SELECT * FROM card_observations WHERE session_id = ? ORDER BY observation_id')
        .all(sessionId) as ObservationRow[]
    ).map(fromRow);
  }
}
