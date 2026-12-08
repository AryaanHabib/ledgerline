import { ALLOWED_ACTIONS, Proposal } from './schema';
import { computeFacts, SETTLEMENT_LAG_DAYS } from './facts';
import type { Entry } from '../ledger';

/**
 * Server-side checks between "the model said so" and "money moves". Three layers:
 *
 * 1. Allowed: is this action permitted for this kind of exception at all? (fixed table)
 * 2. Appropriate: do the code-computed facts support it?
 *      - book_processor_fee needs fee evidence: the gap equals the standard fee (within 1 cent),
 *        or the partner wrote that exact amount in the description. The word "FEE" alone is not evidence.
 *      - wait_for_next_settlement is only allowed inside the settlement lag. Waiting on a payment
 *        that has been missing for two weeks is not a plan.
 * 3. Amount: the SERVER computes the ledger entries from the exception's own numbers.
 *    The model's text is never parsed for amounts.
 *
 * The same checks run when a proposal is stored AND again when a human approves,
 * so a reviewer's override can't skip them either.
 */

export type ExceptionRow = {
  id: number;
  kind: string;
  processor_ref: string;
  ledger_amount_cents: number | null;
  file_amount_cents: number | null;
  details: Record<string, unknown>;
};

export class GuardrailError extends Error {}

function factsFor(ex: ExceptionRow) {
  return computeFacts({
    kind: ex.kind,
    ledgerAmountCents: ex.ledger_amount_cents,
    fileAmountCents: ex.file_amount_cents,
    details: ex.details,
  });
}

/** Layers 1 and 2. Throws GuardrailError with a reason a reviewer can read. */
export function assertActionAllowed(ex: ExceptionRow, actionType: string): void {
  const allowed = ALLOWED_ACTIONS[ex.kind];
  if (!allowed) throw new GuardrailError(`Unknown exception kind ${ex.kind}`);
  if (!allowed.includes(actionType as never)) {
    throw new GuardrailError(`Action ${actionType} is not allowed for ${ex.kind} (allowed: ${allowed.join(', ')})`);
  }
  const facts = factsFor(ex);
  if (actionType === 'book_processor_fee' && !facts.feeEvidence) {
    throw new GuardrailError(
      `No fee evidence: difference is ${facts.differenceCents} cents, standard fee is ${facts.standardFeeCents} cents, ` +
        `and the description does not state the difference. Escalate instead.`,
    );
  }
  if (actionType === 'wait_for_next_settlement' && !facts.withinSettlementLag) {
    throw new GuardrailError(
      `Unsettled for ${facts.daysUnsettled} days, beyond the ${SETTLEMENT_LAG_DAYS}-day settlement lag; waiting is not appropriate. Escalate instead.`,
    );
  }
}

export function checkProposal(ex: ExceptionRow, proposal: Proposal): void {
  assertActionAllowed(ex, proposal.action.type);
}

/** Layer 3. Returns the balanced ledger entries an approved action will post, or [] if it posts nothing. */
export function entriesForAction(ex: ExceptionRow, actionType: string): Entry[] {
  assertActionAllowed(ex, actionType);
  switch (actionType) {
    case 'book_processor_fee': {
      if (ex.ledger_amount_cents == null || ex.file_amount_cents == null) {
        throw new GuardrailError('Fee booking needs both ledger and file amounts');
      }
      const fee = ex.ledger_amount_cents - ex.file_amount_cents;
      // Belt and braces: even with evidence, a "fee" over 10% of the payment is a problem, not a fee.
      if (fee > Math.ceil(ex.ledger_amount_cents * 0.1)) {
        throw new GuardrailError(`Difference of ${fee} cents is over 10% of the payment; escalate instead`);
      }
      return [
        { account: 'processor_fees', debit: fee },
        { account: 'cash_clearing', credit: fee },
      ];
    }
    case 'move_to_suspense': {
      const amount = ex.file_amount_cents;
      if (amount == null || amount <= 0) throw new GuardrailError('Suspense needs a positive settled amount');
      return [
        { account: 'cash_clearing', debit: amount },
        { account: 'suspense', credit: amount },
      ];
    }
    case 'wait_for_next_settlement':
    case 'escalate':
      return [];
    default:
      throw new GuardrailError(`Unknown action ${actionType}`);
  }
}
