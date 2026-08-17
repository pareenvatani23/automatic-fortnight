# Acceptance criteria → where they are covered

Every criterion is covered by an automated test. `npm test` runs the workflow
and ingestion suites; `npm run e2e` runs the full stack (real Temporal server,
real SMTP, real ingestion) and is also run in CI.

| Criterion | Covered by |
| --- | --- |
| Correspondence workflow starts with N waiting rules → N children with deterministic ids | `tests/correspondence.test.ts` → *N waiting rules produce N children with deterministic ids*; `scripts/e2e.ts` → *children use deterministic ids* |
| Single broker email with multiple attachments resolves multiple children independently | `tests/ingestion.test.ts` → *one email with three attachments fans out into one signal per rule*; `tests/correspondence.test.ts` → *one email with multiple attachments resolves multiple children independently*; `scripts/e2e.ts` (one email, two attachments, two rules) |
| Duplicate broker email does not double-resolve any rule | `tests/correspondence.test.ts` → *duplicate broker email does not double-resolve a rule*; `tests/ingestion.test.ts` → *the same email delivered twice produces no second signal*; `scripts/e2e.ts` sends the identical email twice |
| Rule with no response completes as `NOT_RECEIVED` at its configured timeout | `tests/correspondence.test.ts` → *a rule with no response settles as NOT_RECEIVED at its configured timeout* (also asserts per-rule reminder cadence); `scripts/e2e.ts` leaves one rule unanswered |
| Capacity recalculation triggered exactly once per correspondence cycle, after all rules settle | `tests/correspondence.test.ts` → *capacity is recalculated exactly once per correspondence cycle* and *a redelivered correspondenceComplete signal does not retrigger capacity again*; `scripts/e2e.ts` asserts `capacityCalculations == 2` (initial + one retrigger) |
| Application withdrawal cancels correspondence and cascades to all pending children | `tests/correspondence.test.ts` → *withdrawal cancels correspondence and cascades to all pending children* (asserts every child is `CANCELLED` and ran its cleanup email) |
| Simulated worker loss mid-wait: workflows resume with timers and state intact | `tests/correspondence.test.ts` → *a rule child survives worker loss mid-wait and resumes with state intact* (worker 1 is shut down mid-wait; worker 2 finishes the cycle, and the request email is not re-sent) |
| Temporal UI visible from a hosted endpoint | `deploy/docker-compose.yml` + `deploy/Caddyfile` expose it at `/temporal/` behind basic auth; `.github/workflows/deploy.yml` smoke-tests that path after each deploy |
| Build and deploy via GitHub Actions | `.github/workflows/ci.yml` (typecheck, tests, e2e against a real server, image build) and `.github/workflows/deploy.yml` (GHCR publish + compose rollout over SSH) |
| Send an email with an attachment to a fake inbox and have Temporal pick it up | Mailpit in the compose stack (SMTP `:1025`, UI at `/mail/`); `npm run send-email` sends one; `npm run e2e` proves the round trip |

## Additional behaviour covered

| Behaviour | Test |
| --- | --- |
| An attachment for an already-settled rule falls back to the parent instead of erroring | `tests/ingestion.test.ts` → *an attachment for a settled rule falls back to the parent* |
| The parent dispatches an unmapped document to a matching open rule | `tests/correspondence.test.ts` → *an unmapped document is dispatched by the parent to a matching open rule* |
| A document that fails validation leaves the rule open for a replacement | `tests/correspondence.test.ts` → *a rejected document keeps the rule open for a replacement* |
| Our own outbound correspondence is never ingested as a broker reply | `tests/ingestion.test.ts` → *our own outbound correspondence is never ingested* |
| Classification precedence (plus-address > headers > filename > tag > keywords) | `tests/ingestion.test.ts` → *classification precedence* |
| Signals to a closed child fail loudly at the client rather than reopening anything | `tests/correspondence.test.ts` → *signals after resolution are ignored rather than reopening a rule* |
