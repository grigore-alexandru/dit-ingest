import type { ApiPlan } from '@dit/shared';
import { formatDuration } from '../lib/format.js';

/** Approval is refused locally while anything blocks it; the server enforces the same rules. */
export function approveBlockers(plan: ApiPlan): string[] {
  const out = [...plan.blockers];
  if (plan.inbox.length > 0 && !out.some((b) => b.toLowerCase().includes('inbox'))) {
    out.unshift(`${String(plan.inbox.length)} file(s) in the Inbox need a decision`);
  }
  if (plan.state !== 'draft') out.push(`ApiPlan is ${plan.state}`);
  return out;
}

export function ApproveBar({
  plan,
  busy,
  onApprove,
  onStart,
}: {
  plan: ApiPlan;
  busy: boolean;
  onApprove: () => void;
  onStart: () => void;
}) {
  const blockers = approveBlockers(plan);
  const canApprove = plan.state === 'draft' && plan.approvable && plan.inbox.length === 0 && !busy;
  return (
    <div className="approve-bar" data-testid="approve-bar">
      <div style={{ flex: 1, minWidth: 0 }}>
        {plan.state === 'draft' && blockers.length > 0 ? (
          <div>
            <strong className="accent">Cannot approve yet</strong>
            <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
              {blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        ) : plan.state === 'draft' ? (
          <div>
            <strong>Ready to approve.</strong>{' '}
            <span className="muted">
              Approval freezes this exact plan. Estimated duration{' '}
              {formatDuration(plan.estimatedSeconds)}.
            </span>
          </div>
        ) : plan.state === 'expired' ? (
          <div>
            <strong className="accent">ApiPlan expired</strong>{' '}
            <span className="muted">{plan.expiredReason}</span>
          </div>
        ) : (
          <div>
            <strong>ApiPlan {plan.state}.</strong>{' '}
            <span className="muted">
              The engine re-checks card, destinations and space at start.
            </span>
          </div>
        )}
      </div>
      <span className="mono faint" title={plan.planHash} data-testid="plan-hash">
        sha256 {plan.planHash.slice(0, 12)}…
      </span>
      {plan.state === 'approved' ? (
        <button className="btn btn-primary" disabled={busy} onClick={onStart}>
          Start copy
        </button>
      ) : (
        <button
          className="btn btn-primary"
          disabled={!canApprove}
          onClick={onApprove}
          title={`Approve plan ${plan.planHash}`}
        >
          Approve plan · {plan.planHash.slice(0, 8)}
        </button>
      )}
    </div>
  );
}
