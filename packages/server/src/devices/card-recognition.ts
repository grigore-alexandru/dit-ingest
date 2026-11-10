import { randomUUID } from 'node:crypto';
import type { CardFingerprint, CardId, CardIdentity, CardRecognition } from '@dit/shared';
import { DitError } from '../errors/index.js';
import type { CardListingEntry } from './card-fingerprint.js';
import type { CardGenerationRecord, CardRecord, IdentityStore } from './identity-store.js';

export interface CardObservation {
  fingerprint: CardFingerprint;
  listing: CardListingEntry[];
  samplePaths: string[];
}

export interface RecognitionContext {
  /** Cards currently inserted (another card cannot be one of them: same serial/content ⇒ clone). */
  connectedCardIds?: ReadonlySet<CardId>;
}

export interface ListingDiff {
  added: string[];
  removed: string[];
  /** Same path, different size: the name now holds other content. */
  changed: string[];
  common: number;
}

export interface RecognitionDecision {
  recognition: CardRecognition;
  /** The known card, or null for a card seen for the first time. */
  cardId: CardId | null;
  /** Generation the observation belongs to (previous + 1 on `reformatted`, 1 for a new card). */
  generation: number;
  /** A new card whose content is identical to this known card (or shares its serial while both are inserted). */
  cloneOf: CardId | null;
  /** A new card with the label and capacity of these known cards: maybe the same card, reformatted (ask the user). */
  possibleReformatOf: CardId[];
  diff: ListingDiff;
}

const key = (p: string): string => p.normalize('NFC').toLowerCase();

/** Case-insensitive (NFC) comparison of two listings by path, with size as the content check. */
export function diffListings(
  before: readonly CardListingEntry[],
  after: readonly CardListingEntry[],
): ListingDiff {
  const old = new Map(before.map((e) => [key(e.relPath), e]));
  const cur = new Map(after.map((e) => [key(e.relPath), e]));
  const added: string[] = [];
  const changed: string[] = [];
  let common = 0;
  for (const [k, e] of cur) {
    const o = old.get(k);
    if (o === undefined) added.push(e.relPath);
    else if (o.size !== e.size) changed.push(e.relPath);
    else common += 1;
  }
  const removed = [...old].filter(([k]) => !cur.has(k)).map(([, e]) => e.relPath);
  return { added, removed, changed, common };
}

const EMPTY_DIFF: ListingDiff = { added: [], removed: [], changed: [], common: 0 };

/** Outcome of an observation against one known card that is believed to be the same card. */
function outcomeAgainst(
  prev: CardGenerationRecord,
  obs: CardObservation,
): { recognition: CardRecognition; diff: ListingDiff } {
  const diff = diffListings(prev.listing, obs.listing);
  if (prev.fingerprint.listingHash === obs.fingerprint.listingHash)
    return { recognition: 'same-unchanged', diff };
  // Old files gone, or the same names now hold other content ⇒ reformatted (spec: same-serial reformat).
  if (prev.listing.length > 0 && diff.common === 0 && diff.changed.length === 0)
    return { recognition: 'reformatted', diff };
  if (diff.changed.length > 0) return { recognition: 'reformatted', diff };
  const sameSamples =
    prev.samplePaths.length > 0 &&
    prev.samplePaths.length === obs.samplePaths.length &&
    prev.samplePaths.every((p, i) => key(p) === key(obs.samplePaths[i] ?? ''));
  if (sameSamples && prev.fingerprint.sampleHash !== obs.fingerprint.sampleHash)
    return { recognition: 'reformatted', diff };
  if (diff.added.length > 0) return { recognition: 'same-new-files', diff };
  if (diff.removed.length > 0) return { recognition: 'same-deleted-files', diff };
  return { recognition: 'same-unchanged', diff }; // only mtimes moved (e.g. FAT local time read in another zone)
}

/** Content strong enough to call it the same card when no serial can tell (≥ half of the old files). */
function contentMatches(prev: CardGenerationRecord, obs: CardObservation): number {
  if (prev.listing.length === 0) return 0;
  if (prev.fingerprint.listingHash === obs.fingerprint.listingHash) return Number.MAX_SAFE_INTEGER;
  const d = diffListings(prev.listing, obs.listing);
  return d.common > 0 && d.common * 2 >= prev.listing.length ? d.common : 0;
}

function newCard(
  obs: CardObservation,
  cards: CardRecord[],
  cloneOf: CardId | null,
  exclude: ReadonlySet<CardId>,
): RecognitionDecision {
  const serial = obs.fingerprint.volumeSerial;
  const possibleReformatOf = cards
    .filter(
      (c) =>
        !exclude.has(c.cardId) &&
        c.cardId !== cloneOf &&
        c.latest.fingerprint.label === obs.fingerprint.label &&
        c.latest.fingerprint.capacityBytes === obs.fingerprint.capacityBytes &&
        c.latest.fingerprint.volumeSerial !== serial,
    )
    .map((c) => c.cardId);
  return {
    recognition: 'unknown',
    cardId: null,
    generation: 1,
    cloneOf,
    possibleReformatOf,
    diff: EMPTY_DIFF,
  };
}

/**
 * Decides which of the five outcomes an observed card is (spec "Identitatea cardurilor"). Read-only.
 * 1. Same serial as a known (not inserted) card ⇒ that card; the listing decides the outcome.
 * 2. No serial on either side ⇒ a known card with clearly overlapping content.
 * 3. Otherwise a new card; identical content to a known card ⇒ `cloneOf`; same label + capacity ⇒
 *    `possibleReformatOf` (the user may confirm it is the same physical card).
 */
export function recognizeCard(
  store: IdentityStore,
  obs: CardObservation,
  ctx: RecognitionContext = {},
): RecognitionDecision {
  const connected = ctx.connectedCardIds ?? new Set<CardId>();
  const cards = store.listCards();
  const serial = obs.fingerprint.volumeSerial;

  if (serial !== null) {
    const sameSerial = cards.filter((c) => c.latest.fingerprint.volumeSerial === serial);
    const available = sameSerial.filter((c) => !connected.has(c.cardId));
    if (available.length > 0) {
      const best = available
        .map((c) => ({ c, d: diffListings(c.latest.listing, obs.listing) }))
        .sort((a, b) => b.d.common - a.d.common)[0];
      if (best !== undefined) {
        const { recognition, diff } = outcomeAgainst(best.c.latest, obs);
        const generation = best.c.latest.generation + (recognition === 'reformatted' ? 1 : 0);
        return {
          recognition,
          cardId: best.c.cardId,
          generation,
          cloneOf: null,
          possibleReformatOf: [],
          diff,
        };
      }
    }
    if (sameSerial[0] !== undefined) return newCard(obs, cards, sameSerial[0].cardId, connected);
  }

  const unknownSerial = cards.filter(
    (c) =>
      !connected.has(c.cardId) && (serial === null || c.latest.fingerprint.volumeSerial === null),
  );
  const scored = unknownSerial
    .map((c) => ({ c, score: contentMatches(c.latest, obs) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const hit = scored[0];
  if (hit !== undefined) {
    const { recognition, diff } = outcomeAgainst(hit.c.latest, obs);
    const generation = hit.c.latest.generation + (recognition === 'reformatted' ? 1 : 0);
    return {
      recognition,
      cardId: hit.c.cardId,
      generation,
      cloneOf: null,
      possibleReformatOf: [],
      diff,
    };
  }

  const twin =
    obs.fingerprint.fileCount > 0
      ? cards.find((c) => c.latest.fingerprint.listingHash === obs.fingerprint.listingHash)
      : undefined;
  return newCard(obs, cards, twin?.cardId ?? null, connected);
}

const SHORT_LABEL = /^CARD-(\d+)$/;

/** Next free physical label "CARD-NN" (spec: optional sticker label). */
export function proposeShortLabel(store: IdentityStore): string {
  let max = 0;
  for (const c of store.listCards()) {
    const m = SHORT_LABEL.exec(c.shortLabel ?? '');
    if (m?.[1] !== undefined) max = Math.max(max, Number(m[1]));
  }
  return `CARD-${String(max + 1).padStart(2, '0')}`;
}

export interface RecordOptions {
  nowIso: string;
  newCardId?: () => CardId;
}

/** Persists a decision and returns the card's identity. */
export function recordRecognition(
  store: IdentityStore,
  obs: CardObservation,
  decision: RecognitionDecision,
  opts: RecordOptions,
): CardIdentity {
  if (decision.cardId === null) {
    const cardId = (opts.newCardId ?? (() => randomUUID() as CardId))();
    const shortLabel = proposeShortLabel(store);
    store.createCard(
      { cardId, shortLabel, createdAt: opts.nowIso, cloneOf: decision.cloneOf },
      { cardId, generation: 1, ...obs, firstSeenAt: opts.nowIso, lastSeenAt: opts.nowIso },
    );
    return { cardId, generation: 1, recognition: 'unknown', shortLabel };
  }
  const card = store.getCard(decision.cardId);
  if (card === null)
    throw new DitError('NOT_FOUND', 'Recognized card no longer exists', {
      cardId: decision.cardId,
    });
  const isNewGeneration = decision.generation !== card.latest.generation;
  store.putGeneration({
    cardId: card.cardId,
    generation: decision.generation,
    ...obs,
    firstSeenAt: isNewGeneration ? opts.nowIso : card.latest.firstSeenAt,
    lastSeenAt: opts.nowIso,
  });
  return {
    cardId: card.cardId,
    generation: decision.generation,
    recognition: decision.recognition,
    shortLabel: card.shortLabel,
  };
}

export function recognizeAndRecord(
  store: IdentityStore,
  obs: CardObservation,
  opts: RecordOptions & RecognitionContext,
): { identity: CardIdentity; decision: RecognitionDecision } {
  const decision = recognizeCard(store, obs, opts);
  return { identity: recordRecognition(store, obs, decision, opts), decision };
}

/**
 * The user confirms that a card recorded as new is a reformatted known card: its generations move
 * under the known card (as the next generations) and history stays linked (spec).
 */
export function confirmSamePhysicalCard(
  store: IdentityStore,
  newCardId: CardId,
  knownCardId: CardId,
): CardIdentity {
  const fresh = store.getCard(newCardId);
  const known = store.getCard(knownCardId);
  if (fresh === null || known === null || newCardId === knownCardId) {
    throw new DitError('NOT_FOUND', 'Both cards must exist and differ', { newCardId, knownCardId });
  }
  let generation = known.latest.generation;
  for (const g of store.generations(newCardId)) {
    generation += 1;
    store.putGeneration({ ...g, cardId: knownCardId, generation });
  }
  store.deleteCard(newCardId);
  return {
    cardId: knownCardId,
    generation,
    recognition: 'reformatted',
    shortLabel: known.shortLabel,
  };
}
