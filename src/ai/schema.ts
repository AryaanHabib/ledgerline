import { z } from 'zod';

/**
 * The only shape an AI proposal is allowed to take. Anything else is rejected before it
 * reaches the database. Note what is NOT here: the model never chooses an account freely
 * or moves money. It picks one of a few named actions, and the server decides the amount.
 */
export const Category = z.enum([
  'processor_fee',        // partner deducted its fee from the settlement
  'missing_webhook',      // partner settled money we never received a webhook for
  'timing_difference',    // we recorded it, the partner will settle it in a later file
  'duplicate_settlement', // partner paid the same repayment twice
  'currency_mismatch',    // settled in a different currency than we recorded
  'unexplained',          // none of the above; a human must investigate
]);
export type Category = z.infer<typeof Category>;

export const Action = z.discriminatedUnion('type', [
  // Book the fee: debit processor_fees, credit cash_clearing, for the server-computed difference.
  z.object({ type: z.literal('book_processor_fee') }),
  // Park unattributed money: debit cash_clearing, credit suspense, for the settled amount.
  z.object({ type: z.literal('move_to_suspense') }),
  // Nothing to post; wait for the next settlement file.
  z.object({ type: z.literal('wait_for_next_settlement') }),
  // A human has to act outside the system (call the partner, request a refund, fix data).
  z.object({ type: z.literal('escalate'), reason: z.string().min(1).max(300) }),
]);
export type Action = z.infer<typeof Action>;

export const Proposal = z.object({
  category: Category,
  explanation: z.string().min(10).max(600),
  action: Action,
  confidence: z.number().min(0).max(1),
});
export type Proposal = z.infer<typeof Proposal>;

/** Which actions are allowed for each exception kind. The model can't propose outside this table. */
export const ALLOWED_ACTIONS: Record<string, Action['type'][]> = {
  amount_mismatch: ['book_processor_fee', 'escalate'],
  missing_in_ledger: ['move_to_suspense', 'escalate'],
  missing_in_file: ['wait_for_next_settlement', 'escalate'],
  duplicate_in_file: ['escalate'],
};
