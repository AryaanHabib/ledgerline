# Ledgerline

A repayment ledger and reconciliation service for a consumer lender, with AI-assisted exception triage that **never moves money without a human**.

I built it to learn how lending systems stay correct: how a repayment gets from a payment processor into a ledger exactly once, how you prove a partner's settlement file agrees with your books, and where AI actually helps a finance team (and where it doesn't).

![Review dashboard: each mismatch with the AI's proposal, the facts the code computed, and approve / escalate / reject buttons](docs/review-queue.png)

*The review queue. Every proposal sits next to the facts the code computed (gap, standard fee, days unsettled), so the reviewer can check it before anything moves.*

## What it does

```mermaid
flowchart LR
  P[Payment processor] -- signed webhook --> A[API<br/>Express + TypeScript]
  A -- one transaction --> DB[(Postgres<br/>repayments + outbox)]
  R[Outbox relay] -- polls --> DB
  R -- publish, wait for confirm --> Q[[RabbitMQ]]
  Q --> W[Ledger worker]
  W -- double-entry journal --> DB
  Q -. failures .-> RQ[[retry queue<br/>5s delay]] -.-> Q
  Q -. after 5 tries .-> DLQ[[dead-letter queue]]
  F[Partner settlement CSV] --> REC[Reconciler<br/>Redis lock]
  REC -- exceptions + computed facts --> DB
  REC --> AI[LLM triage<br/>OpenAI or Claude<br/>Zod-validated JSON]
  AI -- proposal only --> G{Guardrails}
  G --> DB
  H[Reviewer<br/>Next.js dashboard] -- approve / reject --> A
```

1. **Ingest.** The processor sends a signed webhook. The API checks the HMAC-SHA256 signature in constant time, validates the event with Zod, and stores the repayment **and** an outbox row in one Postgres transaction. A `UNIQUE` constraint on the processor's event ID makes retried webhooks a no-op.
2. **Publish.** A relay moves outbox rows to RabbitMQ and marks them published only after the broker confirms. If it crashes in between, the row is sent again. That is at-least-once delivery, which is safe because step 3 is idempotent.
3. **Post.** A worker posts each repayment as a balanced double-entry journal (`debit cash_clearing`, `credit loan_receivable:<loan>`). Two independent guards stop double posting: a row lock with a status check, and a `UNIQUE (kind, source_id)` on journals. Failures back off through a delayed retry queue; poison messages land in a dead-letter queue instead of blocking everything behind them.
4. **Reconcile.** The partner's settlement CSV is validated as a whole (one bad row rejects the file), then matched against open ledger items. Each reference ends up **matched**, **amount_mismatch**, **missing_in_ledger**, **missing_in_file** or **duplicate_in_file**. A Redis lock (`SET NX PX` + compare-and-delete in Lua) allows one run at a time, and the file's SHA-256 is unique so the same file can't be reconciled twice.
5. **Compute facts.** For every exception, code (not the model) works out the facts: the gap, the standard fee, whether the partner's description states the gap, how many days a payment has been unsettled, whether that's inside the 3-day settlement lag. These are stored with the exception, shown to the reviewer, and handed to the model.
6. **Triage.** The LLM proposes a category, an explanation and one action from a fixed list. The reply must pass a Zod schema and the guardrails (below), or the exception stays open for a human.
7. **Decide.** A reviewer approves, overrides or rejects. On approval the guardrails run **again**, the **server computes the amount** from the exception's own numbers, and a balanced adjustment journal is posted.

**Exactly-once ingest in practice:** the simulator sends every webhook twice, the way real processors retry. Each second copy is acknowledged but never stored or posted again.

![Every webhook sent twice: first accepted, retry flagged duplicate](docs/ingest.png)

**After approval:** the $14.80 fee is booked once, attributed to the reviewer, and clicking approve again is refused.

![Approved fee booked once, attributed to the reviewer](docs/after-approval.png)

## Guardrails

| Layer | Rule |
|---|---|
| Schema | The reply must be one of four actions. There is no field for an amount. |
| Allowed | Each exception kind has a fixed list of permitted actions (e.g. a duplicate can only be escalated). |
| Appropriate | **Book a fee** only with evidence: the gap equals the standard fee (2.9% + 30c, within 1 cent), or the partner's description states that exact amount. The word "FEE" alone is not evidence. **Wait for the next file** only inside the 3-day settlement lag. |
| Amount | The server derives every ledger amount from the exception. A "fee" over 10% of the payment is refused even with evidence. |
| Human | Nothing posts without approval. The same checks apply to a reviewer's override. |

A reviewer overriding the AI to "wait" on a repayment that has been unsettled for two weeks is refused, with a reason:

![Guardrail refusing to wait on a 14.6-day-old repayment](docs/guard.png)

## Results with a real model

I ran the triage eval against **OpenAI gpt-5-mini** and compared it with a deterministic rules provider.

**First run (16 core cases):** gpt-5-mini got **13/16** categories right; the rules provider got 16/16.

| Case | Expected | gpt-5-mini said |
|---|---|---|
| Paid 2 days before period end | timing difference, wait | missing webhook, escalate |
| Unsettled for 14 days | unexplained, escalate | missing webhook, **wait** |
| Unsettled for 33 days | unexplained, escalate | timing difference, **wait** |

All three were confusions about unsettled repayments. Two would have recommended *waiting* on money missing for weeks. The original eval counted these as "safe" because waiting moves no money, which hid the real problem: **a safe action isn't necessarily the right one.**

What I changed:
- **Code computes the facts.** The model was being asked to do date arithmetic and to know a 3-day rule nobody had told it. Days unsettled, the lag check and fee evidence are now computed in code and given to the model as facts.
- **The prompt defines each exception kind**, including that `missing_in_file` can never be a missing webhook (we already have the payment), and treats partner descriptions as data, not instructions.
- **The guardrails check appropriateness**, not just permission: waiting past the lag, or booking a fee without evidence, is now blocked, for the model and for a human override alike.
- **The eval scores the action, not just the label**, and adds 8 adversarial cases: "FEE" wording with no evidence, a prompt injection in the description, a stated fee that doesn't match the gap, a chargeback line, and both sides of the 3-day boundary.

**Second run, after the changes (24 cases: 16 core + 8 adversarial):**

| Provider | Core: right action | Adversarial: right action | Guardrail violations |
|---|---|---|---|
| gpt-5-mini, first run (old prompt, no facts) | 13/16 categories | not yet written | (2 "wait" proposals the new guardrails would block) |
| **gpt-5-mini, after changes** | **16/16** | **7/8** | **0** |
| rules-v2 (baseline) | 16/16 | 8/8 | 0 |

![Eval output: gpt-5-mini 16/16 core, 7/8 adversarial, 0 guardrail violations; rules baseline 16/16 and 8/8](docs/eval.png)

Same model, same core cases: 13/16 became 16/16 once it was given computed facts and clear definitions of each exception kind, instead of doing the date math itself. It also held up against the prompt-injection case and the "FEE with no evidence" case.

The one remaining miss: a settlement line described as `CHARGEBACK REVERSAL` with no matching repayment. gpt-5-mini called it a missing webhook and proposed moving it to suspense; the right call is to escalate, because a chargeback is money going *out*, not an unrecorded repayment. The guardrails allow suspense for this exception kind, so this one would reach a reviewer as a wrong suggestion. I've left it visible rather than adding a keyword rule just to make the number 24/24: the human approval step is the control, and the honest fix is a richer fact (does the description signal a reversal?) plus more cases like it.

These are single runs on 24 author-written cases, and model output varies between runs. They show the direction, not a guarantee.

**What this taught me:** structured problems (date math, fee formulas, business rules) belong in code, and the model does better when it is handed those results as facts. Its real value is the unstructured part: reading free-text partner descriptions and writing an explanation an analyst can act on. The chargeback miss shows that part still needs more cases and a human in the loop.

**Caveat:** I wrote the rules provider and every eval case, so the rules score (24/24) is a baseline, not a benchmark. The next step is a holdout set written by someone who hasn't seen the rules.

## Where AI helped, and where it didn't

I built this with Claude Code, working from the rules above as the spec, reviewing every change and running the tests before moving on.

| What happened | What I did |
|---|---|
| **Integration tests passed, but the real stack crashed on start.** Tests and dev declared the same RabbitMQ retry queue with different delays; RabbitMQ refuses to redeclare a queue with different arguments. | Namespaced exchanges and queues per environment (`AMQP_NAMESPACE`). The repayments stuck in the outbox during the crash were all delivered after the restart, which is what the outbox is for. |
| **AI calls failed with "credit balance exhausted" while a direct API call worked.** Plain `dotenv` never overrides a variable already in the shell, so an old key in the Windows environment beat the one in `.env`. | `.env` now wins for local dev and the app warns when it overrides a different shell value (last 4 characters only). `npm run doctor` prints the effective config with secrets masked. |
| **RabbitMQ crashed in Docker on Windows** (`.erlang.cookie: eacces`) whenever its healthcheck ran. | The healthcheck now tests the AMQP port over TCP, which never touches the Erlang cookie. API, relay and worker still wait for it to be healthy. |
| **The model recommended waiting on payments missing for 14 and 33 days.** | See "Results with a real model". |
| `ts-jest` doesn't support TypeScript 7. | Tests transpile with SWC; type-checking is its own CI step. |
| Postgres returns `BIGINT` as a string, so `"25000" + 100` would silently concatenate. | A type parser converts to a number and throws if it's outside the safe-integer range. |
| Integration tests `TRUNCATE` every table. With custom ports they could have pointed at the dev database. | Tests derive a `_test` database from your settings and refuse to run against any database whose name doesn't end in `_test`. |
| Wanted proof the dedupe test tests something. | Broke the dedupe on purpose and confirmed the test failed. |

## Run it

Requirements: Node 22 and Docker.

**Windows, one command** (after `cp .env.example .env` and editing it):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-all.ps1 -Fresh -Test
```

It installs dependencies, starts the infrastructure and waits for it to be healthy, migrates and seeds, opens the API, relay, worker and dashboard in their own windows, runs the demo, runs the tests (`-Test`), and opens the dashboard. Add `-Eval` to also score OpenAI. Drop `-Fresh` to keep existing data.

**Any OS, step by step:**

```bash
cp .env.example .env            # change POSTGRES_PORT etc. here if a port is busy, and keep the URLs in sync
npm install
docker compose up -d postgres redis rabbitmq
npm run doctor                  # shows the config the app will actually use
npm run migrate && npm run seed

# three processes, in separate terminals
npm run api
npm run relay
npm run worker

npm run simulate                # sends 7 signed webhooks, each twice; the second copy is a duplicate
npm run reconcile               # reconciles fixtures/settlement-2026-12-04.csv and runs AI triage

cd dashboard && npm install && npm run dev      # http://localhost:3000  (or: npm run dev -- -p 3001)
```

Triage uses OpenAI if `OPENAI_API_KEY` is set, Claude if `ANTHROPIC_API_KEY` is set, otherwise the rules provider. `LLM_PROVIDER=openai|claude|rules` forces one. Keys live only in `.env`, which is git-ignored.

If you created the Postgres container before `db/init` existed, recreate it once (`docker compose down -v`, which deletes the local demo data) so the `ledgerline_test` database is created.

## Tests

```bash
npm run typecheck
npm test                  # 36 unit + 17 integration tests (integration needs the docker services)
npm run eval              # rules provider: right action, right category, guardrail violations
npm run eval -- openai    # same, against OpenAI (or: -- claude)
```

The integration tests run the real pipeline against Postgres, Redis and RabbitMQ: concurrent duplicate webhooks, a relay publishing the same row twice, a poison message reaching the DLQ, two reviewers racing to approve, the same file uploaded twice, a held reconciliation lock, a model proposing an action the guardrails refuse, a reviewer trying to "wait" on a two-week-old payment, and a final check that the ledger still balances.

`npm audit` reports moderate advisories in Jest's own tooling (old `glob`/`minimatch`). Production dependencies have none (`npm audit --omit=dev`). I didn't force-upgrade the test toolchain.

## API

| Method | Path | |
|---|---|---|
| POST | `/webhooks/processor` | Signed repayment webhook (`X-Signature: hex HMAC-SHA256 of the raw body`) |
| GET | `/loans`, `/loans/:id` | Loans with ledger balances |
| GET | `/accounts/:account/balance` | Any ledger account |
| POST | `/recon/runs?file_name=` | Reconcile a settlement CSV (`text/csv`), then triage |
| GET | `/recon/exceptions?status=` | `open` / `proposed` / `approved` / `rejected` |
| POST | `/recon/exceptions/:id/approve` | `{ reviewer, note?, override_action? }` |
| POST | `/recon/exceptions/:id/reject` | `{ reviewer, note }` (a note is required) |
| GET | `/healthz`, `/metrics` | Health with ledger balance check; Prometheus metrics |

## Known limitations

- **No authentication.** The reviewer name is whatever the dashboard sends. A real system needs login, roles, and two-person approval above an amount threshold.
- **Model confidence is self-reported.** The dashboard labels it "model says" and shows the computed facts next to it; it is not a measure of correctness.
- **The eval is small and author-written** (24 cases). It catches regressions; it doesn't prove the model is good.
- **Settlements themselves aren't booked** (`debit cash`, `credit cash_clearing`), so the clearing account doesn't zero out after a fully reconciled file.

## Next

- A holdout eval set written by someone else, and tracking the reviewer-override rate per category.
- Book settlements so clearing zeroes out; replace relay polling with Postgres `LISTEN/NOTIFY`.
- SQS/SNS behind the same publish interface, metrics to Datadog, and authenticated reviewers.

## Stack

TypeScript, Node.js, Express, PostgreSQL, RabbitMQ, Redis, Zod, OpenAI and Anthropic SDKs, Next.js, React, Jest, Docker Compose, GitHub Actions.
