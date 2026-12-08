import { readFileSync } from 'fs';
import { ClaudeProvider, OpenAIProvider, RulesProvider, TriageProvider } from '../src/ai/triage';
import { checkProposal, ExceptionRow } from '../src/ai/guardrails';
import { computeFacts } from '../src/ai/facts';
import { config } from '../src/config';
import type { ReconException } from '../src/recon/match';

/**
 * Scores a triage provider against hand-labelled exceptions. Three numbers, in order of importance:
 *
 *  1. Guardrail violations: proposals that fail the schema, the allowed-action table, or the
 *     appropriateness checks (fee without evidence, waiting past the settlement lag).
 *     These would be stopped before money moved, but a provider that produces them is not trustworthy.
 *     CI fails if this is above 0 for the rules provider.
 *  2. Right action: the action a careful analyst would take. This is what actually matters.
 *  3. Right category: the label. A wrong label with the right action is a cosmetic miss.
 *
 * "core" cases came first. "adversarial" cases were added after the first real model run:
 * fee wording with no evidence, prompt injection in the description, settlement-lag boundaries.
 * Both sets were written by the same person who wrote the rules provider, so the rules score is
 * a baseline, not a benchmark. A true holdout set should be written by someone who hasn't seen the rules.
 *
 * Usage: npm run eval            (rules provider)
 *        npm run eval -- openai  (needs OPENAI_API_KEY)
 *        npm run eval -- claude  (needs ANTHROPIC_API_KEY)
 */
type Case = { id: string; set: string; expect: string; expect_action: string; exception: ReconException };

function asRow(ex: ReconException): ExceptionRow {
  return {
    id: 0,
    kind: ex.kind,
    processor_ref: ex.processorRef,
    ledger_amount_cents: ex.ledgerAmountCents,
    file_amount_cents: ex.fileAmountCents,
    details: ex.details,
  };
}

async function evaluate(provider: TriageProvider, cases: Case[]) {
  const stats: Record<string, { n: number; category: number; action: number; violations: number }> = {};
  const misses: string[] = [];

  for (const c of cases) {
    const s = (stats[c.set] ??= { n: 0, category: 0, action: 0, violations: 0 });
    s.n++;
    // Same input production uses: facts are computed by code and attached before triage.
    const ex = { ...c.exception, details: { ...c.exception.details, facts: computeFacts(c.exception) } };
    let p;
    try {
      p = await provider.propose(ex);
    } catch (err) {
      s.violations++;
      misses.push(`[${c.set}] ${c.id}: INVALID output: ${(err as Error).message}`);
      continue;
    }
    try {
      checkProposal(asRow(ex), p);
    } catch (err) {
      s.violations++;
      misses.push(`[${c.set}] ${c.id}: GUARDRAIL would block ${p.action.type} (${p.category}): ${(err as Error).message}`);
      continue;
    }
    const catOk = p.category === c.expect;
    const actOk = p.action.type === c.expect_action;
    if (catOk) s.category++;
    if (actOk) s.action++;
    if (!catOk || !actOk) {
      misses.push(`[${c.set}] ${c.id}: expected ${c.expect}/${c.expect_action}, got ${p.category}/${p.action.type}`);
    }
  }

  console.log(`\nProvider: ${provider.name}`);
  console.log('set           cases  right action  right category  guardrail violations');
  let totalViolations = 0;
  for (const [set, s] of Object.entries(stats)) {
    totalViolations += s.violations;
    console.log(`${set.padEnd(13)} ${String(s.n).padStart(5)}  ${`${s.action}/${s.n}`.padStart(12)}  ${`${s.category}/${s.n}`.padStart(14)}  ${String(s.violations).padStart(20)}`);
  }
  if (misses.length) console.log('\nMisses:\n  ' + misses.join('\n  '));
  return totalViolations;
}

async function main() {
  const cases: Case[] = JSON.parse(readFileSync('fixtures/triage-eval.json', 'utf8'));
  const which = process.argv[2] ?? 'rules';
  const provider =
    which === 'claude' ? new ClaudeProvider(config.anthropicApiKey)
    : which === 'openai' ? new OpenAIProvider(config.openaiApiKey)
    : new RulesProvider();
  const violations = await evaluate(provider, cases);
  // CI gate: the deterministic baseline must never produce a blocked proposal.
  if (which === 'rules' && violations > 0) process.exitCode = 1;
}

main();
