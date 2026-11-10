import type { DriveId, FileHash, FileRecordInput, Plan } from '@dit/shared';
import type { CommitSink, VerifiedRecord } from '../engine/index.js';
import type { Catalog, DriveRegistry } from '../registry/index.js';

/**
 * Engine → registry adapter (G5): called once per durable batch, after the final renames and the directory
 * flush. Each verified copy becomes a file row + a `Verified` destination row in the drive registry (one
 * transaction per drive) and a location in the global catalog.
 */
export class RegistrySink implements CommitSink {
  readonly records: VerifiedRecord[] = [];
  readonly #plan: Plan;
  readonly #registryFor: (destinationId: string) => DriveRegistry;
  readonly #catalog: Catalog;
  readonly #committed = new Set<string>();

  /** `committed`: copies already committed by an earlier run of the same session (resume after a restart). */
  constructor(
    plan: Plan,
    registryFor: (destinationId: string) => DriveRegistry,
    catalog: Catalog,
    committed: readonly VerifiedRecord[] = [],
  ) {
    this.#plan = plan;
    this.#registryFor = registryFor;
    this.#catalog = catalog;
    for (const r of committed) {
      this.#committed.add(`${r.itemId}\u0000${r.destinationId}`);
      this.records.push(r);
    }
  }

  #input(itemId: string, hash: string): FileRecordInput {
    const it = this.#plan.items.find((i) => i.itemId === itemId);
    const src = this.#plan.sources.find((s) => s.sourceId === it?.sourceId);
    return {
      hash: hash as FileHash,
      size: it?.sizeBytes ?? 0,
      originalCardPath: it?.relPath ?? itemId,
      originalName: it?.name ?? itemId,
      cardId: src?.cardId ?? null,
      cardGeneration: src?.generation ?? null,
      cameraSerial: it?.cameraSerial ?? null,
      originalTime: it?.originalTime ?? null,
      correctedTimeUtc: it?.time?.utc ?? null,
      timeSource: it?.time?.source ?? null,
      timeConfidence: it?.time?.confidence ?? null,
      projectId: this.#plan.project.projectId,
      sessionId: this.#plan.sessionId,
    };
  }

  commitBatch(records: VerifiedRecord[]): Promise<void> {
    const byDest = new Map<string, VerifiedRecord[]>();
    for (const r of records)
      byDest.set(r.destinationId, [...(byDest.get(r.destinationId) ?? []), r]);
    try {
      for (const [destinationId, list] of byDest) {
        const reg = this.#registryFor(destinationId);
        const driveId = destinationId as DriveId;
        reg.withBatch(() => {
          for (const r of list) {
            const occupant = reg.files.findOccupant(driveId, r.relPath);
            if (occupant?.destination.status === 'Verified' && occupant.file.hash === r.xxh128)
              continue;
            const rec = reg.files.insert(this.#input(r.itemId, r.xxh128));
            reg.files.markVerified(rec.fileId, driveId, r.relPath, r.xxh128);
          }
        });
        this.#catalog.withBatch(() => {
          for (const r of list) {
            this.#catalog.locations.upsert({
              hash: r.xxh128 as FileHash,
              size: r.sizeBytes,
              driveId,
              relPath: r.relPath,
              status: 'Verified',
            });
          }
        });
      }
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    for (const r of records) {
      this.#committed.add(`${r.itemId}\u0000${r.destinationId}`);
      this.records.push(r);
    }
    return Promise.resolve();
  }

  isVerified(itemId: string, destinationId: string): Promise<boolean> {
    return Promise.resolve(this.#committed.has(`${itemId}\u0000${destinationId}`));
  }
}
