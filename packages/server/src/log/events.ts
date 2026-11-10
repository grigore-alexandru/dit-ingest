import type { Clock } from '../clock/index.js';
import type { Logger } from './logger.js';

/** Structured record of something the engine decided, ran into, or fixed; feeds reports and narration. */
export interface DecisionEvent {
  kind: 'decision' | 'problem' | 'repair';
  sessionId?: string;
  subject: string;
  decision: string;
  reason: string;
  data?: Record<string, unknown>;
  atUtc: string;
}

export function logDecision(logger: Logger, ev: Omit<DecisionEvent, 'atUtc'>, clock: Clock): void {
  const full: DecisionEvent = { ...ev, atUtc: clock.nowUtcIso() };
  const record: Record<string, unknown> = { ...full };
  const msg = `${ev.kind}: ${ev.subject}`;
  if (ev.kind === 'problem') logger.warn(record, msg);
  else logger.info(record, msg);
}
