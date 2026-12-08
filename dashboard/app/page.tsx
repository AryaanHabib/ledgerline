'use client';

import { useCallback, useEffect, useState } from 'react';

/**
 * Review queue for reconciliation exceptions. The AI's proposal is shown next to the raw
 * numbers so the reviewer can check it, and nothing happens until they click a button.
 */

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

type Action = { type: string; reason?: string };
type Exception = {
  id: number;
  kind: string;
  processor_ref: string;
  ledger_amount_cents: number | null;
  file_amount_cents: number | null;
  status: 'open' | 'proposed' | 'approved' | 'rejected';
  ai_category: string | null;
  ai_explanation: string | null;
  ai_action: Action | null;
  ai_confidence: number | null;
  ai_model: string | null;
  applied_action: Action | null;
  decided_by: string | null;
  decision_note: string | null;
  details: { facts?: Facts };
};
type Facts = {
  differenceCents?: number;
  standardFeeCents?: number;
  feeEvidence?: boolean;
  daysUnsettled?: number;
  withinSettlementLag?: boolean;
  settlementLagDays: number;
};

/** The facts the system computed (not the AI). Shown so the reviewer can check the proposal against them. */
function FactsLine({ kind, f }: { kind: string; f?: Facts }) {
  if (!f) return null;
  if (kind === 'amount_mismatch' && f.differenceCents != null) {
    return (
      <div className="facts">
        Gap {money(f.differenceCents)} · standard fee {money(f.standardFeeCents ?? null)} · fee evidence: {f.feeEvidence ? 'yes' : 'no'}
      </div>
    );
  }
  if (kind === 'missing_in_file' && f.daysUnsettled != null) {
    return (
      <div className="facts">
        Unsettled {f.daysUnsettled} days · settlement lag is {f.settlementLagDays} days{f.withinSettlementLag ? '' : ' (overdue)'}
      </div>
    );
  }
  return null;
}
type Loan = { id: string; principal_cents: number; balance_cents: number; status: string; currency: string };

const money = (c: number | null) =>
  c == null ? '—' : `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2 })}`;

const ACTION_LABEL: Record<string, string> = {
  book_processor_fee: 'Book fee',
  move_to_suspense: 'Move to suspense',
  wait_for_next_settlement: 'Wait for next file',
  escalate: 'Escalate',
};

export default function Page() {
  const [exceptions, setExceptions] = useState<Exception[]>([]);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState<string>('proposed');
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reviewer, setReviewer] = useState('analyst@ledgerline.dev');

  const load = useCallback(async () => {
    try {
      const q = filter === 'all' ? '' : `?status=${filter}`;
      const [ex, ln, ...accts] = await Promise.all([
        fetch(`${API}/recon/exceptions${q}`).then((r) => r.json()),
        fetch(`${API}/loans`).then((r) => r.json()),
        ...['cash_clearing', 'processor_fees', 'suspense'].map((a) => fetch(`${API}/accounts/${a}/balance`).then((r) => r.json())),
      ]);
      setExceptions(ex);
      setLoans(ln);
      setBalances(Object.fromEntries(accts.map((a: { account: string; balance_cents: number }) => [a.account, a.balance_cents])));
      setError(null);
    } catch {
      setError(`Can't reach the API at ${API}. Is it running?`);
    }
  }, [filter]);

  useEffect(() => {
    load();
  }, [load]);

  async function decide(ex: Exception, kind: 'approve' | 'reject', override?: Action) {
    let note: string | undefined;
    if (kind === 'reject') {
      note = window.prompt('Why are you rejecting this proposal?') ?? undefined;
      if (!note) return;
    }
    setBusy(ex.id);
    const res = await fetch(`${API}/recon/exceptions/${ex.id}/${kind}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewer, note, override_action: override }),
    });
    setBusy(null);
    if (!res.ok) setError((await res.json()).error ?? `Request failed (${res.status})`);
    await load();
  }

  return (
    <main>
      <h1>Reconciliation review</h1>
      <p className="sub">
        AI proposals are suggestions. Money only moves when a reviewer approves, the server computes every amount, and
        guardrails re-check the facts on approval. Reviewer name is self-reported in this demo (no login).
      </p>

      <div className="cards">
        <div className="card"><div className="k">Cash clearing</div><div className="v">{money(balances.cash_clearing ?? 0)}</div></div>
        <div className="card"><div className="k">Processor fees booked</div><div className="v">{money(balances.processor_fees ?? 0)}</div></div>
        <div className="card"><div className="k">Suspense (unattributed)</div><div className="v">{money(-(balances.suspense ?? 0))}</div></div>
        <div className="card">
          <div className="k">Reviewing as</div>
          <input value={reviewer} onChange={(e) => setReviewer(e.target.value)} style={{ width: '100%', marginTop: 4, font: 'inherit' }} />
        </div>
      </div>

      <h2>Exceptions</h2>
      <div className="filters">
        {['proposed', 'open', 'approved', 'rejected', 'all'].map((f) => (
          <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}</button>
        ))}
      </div>
      {error && <p className="err">{error}</p>}
      <table>
        <thead>
          <tr>
            <th>Ref</th><th>Exception</th><th>Ledger</th><th>Partner file</th><th>AI proposal</th><th>Status</th><th></th>
          </tr>
        </thead>
        <tbody>
          {exceptions.length === 0 && (
            <tr><td colSpan={7} className="explain">Nothing here.</td></tr>
          )}
          {exceptions.map((ex) => (
            <tr key={ex.id}>
              <td>{ex.processor_ref}</td>
              <td>{ex.kind.replaceAll('_', ' ')}</td>
              <td className="num">{money(ex.ledger_amount_cents)}</td>
              <td className="num">{money(ex.file_amount_cents)}</td>
              <td>
                {ex.ai_category ? (
                  <>
                    <strong>{ex.ai_category.replaceAll('_', ' ')}</strong>
                    {ex.ai_confidence != null && (
                      <span className="explain" title="The model's own estimate. Not a measure of correctness."> · model says {Math.round(ex.ai_confidence * 100)}%</span>
                    )}
                    <div className="explain">{ex.ai_explanation}</div>
                    <FactsLine kind={ex.kind} f={ex.details?.facts} />
                    {ex.ai_action && (
                      <div className="explain">Suggests: {ACTION_LABEL[ex.ai_action.type]}{ex.ai_action.reason ? ` (${ex.ai_action.reason})` : ''}</div>
                    )}
                  </>
                ) : (
                  <span className="explain">{ex.decision_note ?? 'No proposal'}</span>
                )}
              </td>
              <td>
                <span className={`pill ${ex.status}`}>{ex.status}</span>
                {ex.decided_by && <div className="explain">by {ex.decided_by}</div>}
              </td>
              <td>
                {(ex.status === 'proposed' || ex.status === 'open') && (
                  <div className="actions">
                    {ex.ai_action && (
                      <button className="primary" disabled={busy === ex.id} onClick={() => decide(ex, 'approve')}>
                        Approve: {ACTION_LABEL[ex.ai_action.type]}
                      </button>
                    )}
                    {ex.ai_action?.type !== 'escalate' && (
                      <button disabled={busy === ex.id} onClick={() => decide(ex, 'approve', { type: 'escalate', reason: 'Reviewer chose to escalate' })}>
                        Escalate instead
                      </button>
                    )}
                    <button disabled={busy === ex.id} onClick={() => decide(ex, 'reject')}>Reject</button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Loans</h2>
      <table>
        <thead><tr><th>Loan</th><th>Principal</th><th>Balance owed</th><th>Status</th></tr></thead>
        <tbody>
          {loans.map((l) => (
            <tr key={l.id}>
              <td>{l.id}</td>
              <td className="num">{money(l.principal_cents)}</td>
              <td className="num">{money(l.balance_cents)}</td>
              <td>{l.status.replace('_', ' ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
