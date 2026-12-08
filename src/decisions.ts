import { withTransaction } from './db';
import { postJournal } from './ledger';
import { Action } from './ai/schema';
import { ALLOWED_ACTIONS } from './ai/schema';
import { ExceptionRow, GuardrailError, entriesForAction } from './ai/guardrails';

export class DecisionError extends Error {
  constructor(message: string, public status = 409) {
    super(message);
  }
}

/**
 * A human approves an exception. By default they accept the AI's proposed action, but they
 * can override it with any action allowed for that kind (for example, escalate instead).
 *
 * Everything happens in one transaction with the exception row locked, so two reviewers
 * clicking "approve" at the same moment can't both post money. The journal's UNIQUE
 * (kind, source_id) is a second, independent guard against double posting.
 */
export async function approveException(
  id: number,
  reviewer: string,
  opts: { overrideAction?: Action; note?: string } = {},
): Promise<{ journalId: number | null; action: Action }> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<ExceptionRow & { status: string; ai_action: Action | null }>(
      `SELECT id, kind, processor_ref, ledger_amount_cents, file_amount_cents, details, status, ai_action
       FROM recon_exceptions WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const ex = rows[0];
    if (!ex) throw new DecisionError(`Exception ${id} not found`, 404);
    if (ex.status === 'approved' || ex.status === 'rejected') {
      throw new DecisionError(`Exception ${id} was already ${ex.status}`);
    }

    const action = opts.overrideAction ?? ex.ai_action;
    if (!action) throw new DecisionError(`Exception ${id} has no proposal; choose an action explicitly`, 400);
    const parsed = Action.safeParse(action);
    if (!parsed.success) throw new DecisionError('Invalid action', 400);
    if (!ALLOWED_ACTIONS[ex.kind]?.includes(parsed.data.type)) {
      throw new DecisionError(`Action ${parsed.data.type} is not allowed for ${ex.kind}`, 400);
    }

    let entries;
    try {
      entries = entriesForAction(ex, parsed.data.type);
    } catch (err) {
      if (err instanceof GuardrailError) throw new DecisionError(err.message, 422);
      throw err;
    }

    const journalId = entries.length
      ? await postJournal(client, 'adjustment', `exception:${id}`, `${parsed.data.type} for ${ex.processor_ref}`, entries)
      : null;

    await client.query(
      `UPDATE recon_exceptions
       SET status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3,
           applied_action = $4, journal_id = $5
       WHERE id = $1`,
      [id, reviewer, opts.note ?? (opts.overrideAction ? `Overrode AI with ${parsed.data.type}` : null), parsed.data, journalId],
    );
    return { journalId, action: parsed.data };
  });
}

export async function rejectException(id: number, reviewer: string, note: string): Promise<void> {
  if (!note.trim()) throw new DecisionError('A rejection needs a note explaining why', 400);
  await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT status FROM recon_exceptions WHERE id = $1 FOR UPDATE`, [id]);
    if (!rows[0]) throw new DecisionError(`Exception ${id} not found`, 404);
    if (rows[0].status === 'approved' || rows[0].status === 'rejected') {
      throw new DecisionError(`Exception ${id} was already ${rows[0].status}`);
    }
    await client.query(
      `UPDATE recon_exceptions SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1`,
      [id, reviewer, note],
    );
  });
}
