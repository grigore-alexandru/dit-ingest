import fs from 'node:fs';
import nodePath from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CardId,
  IsoUtc,
  ProjectSettings,
  StoredCard,
  Template,
  WriteGuard,
} from '@dit/shared';
import type { CardGenerationRecord, CardRecord, IdentityStore } from '../devices/identity-store.js';

/** A project as the app remembers it (full settings; the catalog keeps the identity row). */
export interface StoredProject {
  settings: ProjectSettings;
  templateId: string;
  createdAt: IsoUtc;
  updatedAt: IsoUtc;
}

/** App-local state that is not media metadata: projects, custom templates, folder sources/destinations. */
export interface AppState {
  schema: 1;
  projects: StoredProject[];
  templates: Template[];
  /** Absolute folders added as read-only sources ("folder source" mode). */
  folderSources: string[];
  /** Absolute folders registered as destinations (each carries `_DIT/drive.json`). */
  folderDestinations: string[];
}

const EMPTY: AppState = {
  schema: 1,
  projects: [],
  templates: [],
  folderSources: [],
  folderDestinations: [],
};

/** Writes JSON atomically (temp file, fsync, rename) after the write guard approved the path (G1). */
export function writeJsonAtomic(file: string, value: unknown, guard: WriteGuard): void {
  guard.assertWritable(file);
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  guard.assertWritable(tmp);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return structuredClone(fallback);
    throw e;
  }
}

export class StateStore {
  readonly #file: string;
  readonly #guard: WriteGuard;
  #state: AppState;

  constructor(file: string, guard: WriteGuard) {
    this.#file = file;
    this.#guard = guard;
    this.#state = { ...EMPTY, ...readJson<Partial<AppState>>(file, EMPTY) };
  }

  get(): Readonly<AppState> {
    return this.#state;
  }

  update(fn: (s: AppState) => void): void {
    const next = structuredClone(this.#state);
    fn(next);
    writeJsonAtomic(this.#file, next, this.#guard);
    this.#state = next;
  }
}

interface CardsFile {
  schema: 1;
  cards: { meta: Omit<CardRecord, 'latest'>; generations: CardGenerationRecord[] }[];
}

/**
 * Adapter: the devices module needs a synchronous `IdentityStore` with full card listings; the registry
 * catalog exposes an async `CatalogIdentityStore` without listings. Cards are kept in a JSON file in the
 * app data folder (synchronous, survives restarts) and every change is mirrored into the catalog so the
 * registry views (`/api/registry/cards`) see them.
 */
export function createJsonIdentityStore(
  file: string,
  guard: WriteGuard,
  mirror: (card: StoredCard) => void,
): IdentityStore {
  const data = readJson<CardsFile>(file, { schema: 1, cards: [] });
  const save = (): void => {
    writeJsonAtomic(file, data, guard);
  };
  const find = (cardId: CardId) => data.cards.find((c) => c.meta.cardId === cardId);
  const toRecord = (c: CardsFile['cards'][number]): CardRecord => {
    const latest = [...c.generations].sort((a, b) => b.generation - a.generation)[0];
    if (latest === undefined) throw new Error('card without generations');
    return { ...structuredClone(c.meta), latest: structuredClone(latest) };
  };
  const mirrorCard = (cardId: CardId): void => {
    const c = find(cardId);
    if (c === undefined) return;
    const r = toRecord(c);
    try {
      mirror({
        cardId,
        generation: r.latest.generation,
        fingerprint: r.latest.fingerprint,
        shortLabel: r.shortLabel,
        firstSeenAt: r.latest.firstSeenAt as IsoUtc,
        lastSeenAt: r.latest.lastSeenAt as IsoUtc,
      });
    } catch {
      // the catalog view is secondary; the JSON store stays authoritative for recognition
    }
  };
  return {
    listCards: () => data.cards.map(toRecord),
    getCard(cardId) {
      const c = find(cardId);
      return c === undefined ? null : toRecord(c);
    },
    createCard(card, first) {
      if (find(card.cardId) !== undefined) throw new Error(`card ${card.cardId} already exists`);
      data.cards.push({
        meta: structuredClone(card),
        generations: [structuredClone({ ...first, cardId: card.cardId })],
      });
      save();
      mirrorCard(card.cardId);
    },
    putGeneration(gen) {
      const c = find(gen.cardId);
      if (c === undefined) throw new Error(`unknown card ${gen.cardId}`);
      c.generations = [
        ...c.generations.filter((g) => g.generation !== gen.generation),
        structuredClone(gen),
      ];
      save();
      mirrorCard(gen.cardId);
    },
    generations(cardId) {
      const c = find(cardId);
      return c === undefined
        ? []
        : [...c.generations]
            .sort((a, b) => a.generation - b.generation)
            .map((g) => structuredClone(g));
    },
    deleteCard(cardId) {
      data.cards = data.cards.filter((c) => c.meta.cardId !== cardId);
      save();
    },
  };
}
