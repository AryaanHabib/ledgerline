import { standardProcessorFee } from '../money';

/**
 * Facts the CODE computes about an exception, before any model sees it.
 *
 * Lesson from the first real eval (gpt-5-mini scored 13/16, the rules baseline 16/16):
 * the model was being asked to do date arithmetic and know a settlement-lag rule nobody
 * told it. Anything deterministic belongs here, computed once, then:
 *   - stored with the exception (so a reviewer sees exactly what the model saw),
 *   - handed to the model as given facts,
 *   - re-checked by the guardrails before money moves.
 * The model's job shrinks to what code can't do well: reading free-text descriptions and
 * explaining the situation in plain English.
 */

/** The partner settles within this many days. Older unsettled repayments are not "timing". */
export const SETTLEMENT_LAG_DAYS = 3;

export type Facts = {
  differenceCents?: number;          // ledger - file (positive = partner settled less)
  sameCurrency?: boolean;
  standardFeeCents?: number;         // 2.9% + 30c of the ledger amount
  matchesStandardFee?: boolean;      // difference within 1 cent of the standard fee
  statedAmountsCents?: number[];     // money amounts written in the description, e.g. "FEE 5.00" -> [500]
  descriptionStatesDifference?: boolean; // the partner wrote the exact difference in the description
  feeEvidence?: boolean;             // matchesStandardFee || descriptionStatesDifference
  daysUnsettled?: number;            // missing_in_file: days between payment and period end
  withinSettlementLag?: boolean;     // daysUnsettled <= SETTLEMENT_LAG_DAYS
  settlementLagDays: number;
};

type ExLike = {
  kind: string;
  ledgerAmountCents: number | null;
  fileAmountCents: number | null;
  details: Record<string, unknown>;
};

/** Finds money-looking amounts ("5.00", "12.5") in free text and returns them in cents. */
export function statedAmounts(description: string): number[] {
  const out: number[] = [];
  for (const m of description.matchAll(/(?<![\d.])(\d{1,7})\.(\d{2})(?![\d.])/g)) {
    out.push(Number(m[1]) * 100 + Number(m[2]));
  }
  return out;
}

export function computeFacts(ex: ExLike): Facts {
  const facts: Facts = { settlementLagDays: SETTLEMENT_LAG_DAYS };
  const description = String(ex.details.description ?? '');

  if (ex.kind === 'amount_mismatch' && ex.ledgerAmountCents != null && ex.fileAmountCents != null) {
    const diff = ex.ledgerAmountCents - ex.fileAmountCents;
    const fee = standardProcessorFee(ex.ledgerAmountCents);
    const stated = statedAmounts(description);
    facts.differenceCents = diff;
    facts.sameCurrency = ex.details.ledgerCurrency === ex.details.fileCurrency;
    facts.standardFeeCents = fee;
    facts.matchesStandardFee = diff > 0 && Math.abs(diff - fee) <= 1;
    facts.statedAmountsCents = stated;
    facts.descriptionStatesDifference = diff > 0 && stated.includes(diff);
    facts.feeEvidence = facts.sameCurrency && (facts.matchesStandardFee || facts.descriptionStatesDifference);
  }

  if (ex.kind === 'missing_in_file' && ex.details.paidAt && ex.details.periodEnd) {
    const days = (Date.parse(String(ex.details.periodEnd)) - Date.parse(String(ex.details.paidAt))) / 86_400_000;
    facts.daysUnsettled = Math.round(days * 10) / 10;
    facts.withinSettlementLag = days <= SETTLEMENT_LAG_DAYS;
  }

  return facts;
}
