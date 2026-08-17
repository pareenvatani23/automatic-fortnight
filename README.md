# Correspondence Workflow

Document collection for loan assessment, built on Temporal. After capacity
calculation, rules that need documents from a broker are handed to a
**correspondence workflow**: one workflow per application, one child workflow
per waiting rule, each with its own timeout, reminders and resolution.

Brokers reply by email. A single reply carrying three attachments resolves three
rules independently — none of the children ever learns they shared an envelope.

```
Referral workflow  (existing)
  ├─ calculateCapacity                       ← activity
  ├─ BAU rules (equifax, bankruptcy)         ← activities, not correspondence
  ├─ starts  Correspondence workflow  ─────────────┐
  │                                                │  correspondence-{appId}
  │   ┌─────────────────────────────────────────── ┤
  │   │  child: corr-{appId}-rule{ruleId}          │  one per waiting rule
  │   │    1. send document-request email          │
  │   │    2. race: documentReceived ⟷ durable timer
  │   │    3. validate → SATISFIED                 │
  │   │       timeout  → NOT_RECEIVED              │
  │   └─ returns its outcome as the workflow result│
  │                                                │
  ├─ ◀── ONE correspondenceComplete signal ────────┘  after all rules settle
  └─ calculateCapacity   ← exactly one retrigger, with the complete picture

Email ingestion (outside Temporal)
  inbound reply → parse MIME → per attachment: (appId, ruleId)
                → signal corr-{appId}-rule{ruleId} directly (N attachments = N signals)
                → unmappable? signal the parent, which knows what is still open
```

## Why this shape

- **One child per waiting rule.** Each rule has an independent lifecycle: its own
  wait (24h/48h), its own reminder cadence, its own clarification loop. Ops can
  see, query, cancel or retry one rule without touching its siblings.
- **Deterministic child ids** (`corr-{appId}-rule{ruleId}`) mean email ingestion
  signals a child directly. There is no dispatch table, no lookup service, and
  nothing to keep in sync.
- **Children never retrigger capacity.** The parent aggregates and signals the
  referral workflow exactly once, so two documents landing seconds apart cannot
  cause two concurrent recalculations.
- **Outcomes travel as workflow results**, not signals. Signals go upward only
  for genuine mid-flight progress.

Synchronous/BAU rules (credit check, bankruptcy check) stay as activities in the
referral workflow — explicitly out of scope for correspondence.

## Seeing it run

Three ways, depending on whether you want to *look* or to *click*:

| | What you get | How |
| --- | --- | --- |
| **GitHub Pages** | A published page with the event histories from a real run and screenshots of the Temporal UI showing it | Automatic — [`stack.yml`](.github/workflows/stack.yml) runs the compose stack in CI, drives one application through it, and publishes the result |
| **Codespaces** | A live, clickable Temporal UI | Open the repository in a Codespace; the devcontainer brings the stack up and forwards the UI on port 8233 |
| **Locally** | Same, on your machine | `docker compose -f deploy/docker-compose.yml up -d` |

GitHub Pages is static hosting, so it cannot serve the Temporal Web UI itself —
the UI needs a live ui-server talking gRPC to a live Temporal frontend. The
published page carries the next best thing: the real exported histories, plus
screenshots of the real UI taken while the stack was up in CI.

## Run it locally

Everything comes up with compose: Temporal, the Temporal Web UI, a fake inbox
(Mailpit), the worker, the API and the email ingestion service, behind a single
reverse proxy.

```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

| Endpoint | What it is |
| --- | --- |
| <http://localhost/temporal/> | **Temporal Web UI** — workflows, histories, pending children |
| <http://localhost/mail/> | Fake inbox — outbound requests and broker replies |
| <http://localhost/api/healthz> | Application API |
| `localhost:1025` | SMTP — send broker replies here |

Basic auth is on by default (`ops` / `correspondence`); change
`BASIC_AUTH_USER` / `BASIC_AUTH_HASH` before exposing anything.

### Without Docker

```bash
npm ci
temporal server start-dev --port 7233 --ui-port 8233   # Temporal + Web UI
mailpit --listen :8025 --smtp :1025                    # fake inbox

npm run worker      # hosts the three workflows and the activities
npm run api         # application + ops API on :3000
npm run ingestion   # polls the inbox, signals rule children
```

## Send a document by email

Start an application with three waiting rules:

```bash
curl -X POST localhost:3000/applications -H 'content-type: application/json' -d '{
  "appId": "APP-1001",
  "brokerEmail": "broker@brokerage.test",
  "applicant": {"name":"Sam Taylor","declaredIncomeMonthly":9000,"declaredExpensesMonthly":7600},
  "waitingRuleIds": ["payslips","lease-agreement","bank-statements"]
}'
```

Three request emails appear in the inbox. Reply with **one** email carrying
**two** attachments:

```bash
npm run send-email -- --app APP-1001 \
  --file samples/payslip.txt --file samples/lease-agreement.txt
```

Both rules resolve independently; `bank-statements` keeps waiting until its
timeout, then settles as `NOT_RECEIVED` and capacity is recalculated once.

Watch it happen in the Temporal UI, or ask the API:

```bash
curl -s localhost:3000/applications/APP-1001 | jq '.rules[] | {ruleId, summary: .detail.summary}'
# "waiting on Lease agreement for investment property, 36h 12m remaining"
```

You can also send from any mail client to `localhost:1025`. Routing works from
any one of: the plus-addressed reply-to
(`documents+APP-1001.payslips@example-bank.test`), our correspondence headers, a
`[APP-1001/payslips]` subject tag, the `APP-1001_payslips_march.pdf` filename
convention, or a keyword match on the filename. Anything still ambiguous is
handed to the correspondence parent, which knows which rules are open.

### Demo the whole cycle in one command

```bash
RULE_TIME_SCALE=0.0002 npm run e2e   # 48h waits become ~35s
```

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/applications` | Start a referral (and its correspondence cycle) |
| `GET` | `/applications/{appId}` | Referral, correspondence and per-rule state incl. time remaining |
| `POST` | `/applications/{appId}/withdraw` | Cancel correspondence; cascades to every pending child |
| `POST` | `/applications/{appId}/rules/{ruleId}/abandon` | Settle one rule now instead of waiting out its timer |
| `POST` | `/ingest/raw-email` | Push a raw MIME message through ingestion (no SMTP needed) |
| `GET` | `/rules` | The waiting-rule catalogue |

## Configuration

Wait durations and reminder cadence are configuration, not code —
[`config/rules.json`](config/rules.json):

```json
{
  "ruleId": "lease-agreement",
  "timeoutHours": 48,
  "reminderOffsetHours": [24, 40],
  "clarifyOnTimeout": true,
  "keywords": ["lease", "tenancy"]
}
```

The catalogue is read *outside* the workflow sandbox and the resolved spec is
passed in as workflow input, so editing it never breaks replay of a run that is
already in flight.

Environment variables: see [`.env.example`](.env.example). `RULE_TIME_SCALE`
shrinks every configured wait for demos and tests.

## Tests

```bash
npm test        # workflow tests (time-skipping server) + ingestion tests
npm run e2e     # full stack, real SMTP, real Temporal server
```

The workflow tests run against Temporal's time-skipping test server, so 24h and
48h waits complete in milliseconds while still exercising real durable timers,
signals, child workflows and cancellation. Acceptance criteria and where each is
covered: [`docs/acceptance.md`](docs/acceptance.md).

## Deployment

Three workflows:

- [`ci.yml`](.github/workflows/ci.yml) — typecheck, both test suites, the
  end-to-end scenario against a real Temporal server and real SMTP, image build.
- [`stack.yml`](.github/workflows/stack.yml) — brings the **whole compose stack**
  up inside the runner (Temporal, Web UI, Postgres, inbox, our three processes),
  drives an application through it, checks the exposed endpoints, exports the
  event histories, screenshots the live Temporal UI, and publishes the result to
  GitHub Pages.
- [`deploy.yml`](.github/workflows/deploy.yml) — publishes to GHCR and rolls the
  compose stack on a Docker host over SSH. Arm it with the `DEPLOY_ENABLED`
  repository variable and the secrets listed at the top of the file.

**One-time setup for Pages**: Settings → Pages → Build and deployment → Source:
**GitHub Actions**. `stack.yml` tries to enable this itself, but the workflow
token is usually not allowed to administer repository settings. Until it is
enabled, the workflow still builds and uploads the site as the `github-pages`
artifact and leaves a warning saying so, rather than failing.

## Further reading

- [`docs/architecture.md`](docs/architecture.md) — component responsibilities,
  idempotency, resilience, and the open questions from the spec
- [`docs/operations.md`](docs/operations.md) — runbook: queries, signals,
  cancelling a rule, reading the Temporal UI
