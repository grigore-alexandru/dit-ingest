import { createHash } from 'node:crypto';
import type { ApprovalToken, IsoUtc } from '@dit/shared';
import type { Clock } from '../clock/index.js';
import { DitError } from '../errors/index.js';

/** JSON with object keys sorted recursively, so equal content always hashes equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, o[k]]),
      );
    }
    return v;
  });
}

/** sha256 (hex) binding an approval to the exact content of a proposal. */
export function contentHash(proposalId: string, content: unknown): string {
  return createHash('sha256').update(canonicalJson({ proposalId, content })).digest('hex');
}

/** Anything approvable: an id, its hash, the hashed content and the ids of its actions. */
export interface Approvable {
  proposalId: string;
  proposalHash: string;
  content: unknown;
  actionIds: readonly string[];
}

/**
 * Creates the token recording the user's explicit approval of `actionIds`. Only the API layer calls this,
 * in response to a user action; nothing in the engine approves on its own.
 */
export function approve(p: Approvable, actionIds: readonly string[], clock: Clock): ApprovalToken {
  assertIntact(p);
  const known = new Set(p.actionIds);
  const unknown = actionIds.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new DitError('INVALID_INPUT', 'Approval names actions not in the proposal', { unknown });
  }
  return {
    proposalId: p.proposalId,
    proposalHash: p.proposalHash,
    actionIds: [...new Set(actionIds)],
    approvedAtUtc: clock.nowUtcIso() as IsoUtc,
  };
}

function assertIntact(p: Approvable): void {
  if (contentHash(p.proposalId, p.content) !== p.proposalHash) {
    throw new DitError('PLAN_HASH_MISMATCH', 'Proposal content does not match its hash', {
      proposalId: p.proposalId,
    });
  }
}

/**
 * Checks that `token` approves this exact proposal and returns the approved action ids.
 * Missing/foreign token → PLAN_NOT_APPROVABLE; changed proposal → PLAN_HASH_MISMATCH.
 */
export function assertApproved(
  p: Approvable,
  token: ApprovalToken | null | undefined,
): Set<string> {
  if (token == null) {
    throw new DitError('PLAN_NOT_APPROVABLE', 'An explicit approval is required', {
      proposalId: p.proposalId,
    });
  }
  if (token.proposalId !== p.proposalId) {
    throw new DitError('PLAN_NOT_APPROVABLE', 'Approval belongs to another proposal', {
      proposalId: p.proposalId,
      tokenProposalId: token.proposalId,
    });
  }
  assertIntact(p);
  if (token.proposalHash !== p.proposalHash) {
    throw new DitError('PLAN_HASH_MISMATCH', 'Proposal changed after approval', {
      proposalId: p.proposalId,
    });
  }
  const known = new Set(p.actionIds);
  const approved = new Set(token.actionIds.filter((id) => known.has(id)));
  if (approved.size !== new Set(token.actionIds).size) {
    throw new DitError('INVALID_INPUT', 'Approval names actions not in the proposal', {
      proposalId: p.proposalId,
    });
  }
  if (approved.size === 0) {
    throw new DitError('PLAN_NOT_APPROVABLE', 'Approval contains no action', {
      proposalId: p.proposalId,
    });
  }
  return approved;
}
