import type { Job, Plan } from '@dit/shared';
import type { CopyRun, ItemCopies } from './card-copies.js';

/** What an ingest job record contributes to card health. */
export function copyRunOf(
  job: Pick<Job, 'createdAt' | 'state'>,
  plan: Plan | undefined,
  copies: ReadonlyMap<string, ItemCopies>,
): CopyRun {
  return {
    createdAt: job.createdAt,
    failed: job.state === 'failed',
    cardIds: new Set(plan?.sources.flatMap((s) => (s.cardId === null ? [] : [s.cardId])) ?? []),
    copies,
  };
}
