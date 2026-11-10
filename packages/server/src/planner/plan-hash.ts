import { createHash } from 'node:crypto';
import type { Plan, PlanHash } from '@dit/shared';

/** JSON with object keys sorted recursively (undefined members dropped), so equal plans hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** sha256 of the canonical plan, excluding the hash itself, the approval and the server-side basis. */
export function hashPlan(plan: Plan): PlanHash {
  const body: Record<string, unknown> = { ...plan };
  delete body.planHash;
  delete body.approval;
  delete body.basis;
  return createHash('sha256').update(canonicalJson(body)).digest('hex') as PlanHash;
}
