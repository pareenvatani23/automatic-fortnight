# Operations runbook

## Finding things

Workflow ids are deterministic, so nothing needs searching:

| What | Workflow id |
| --- | --- |
| Referral | `referral-{appId}` |
| Correspondence cycle | `correspondence-{appId}` |
| One waiting rule | `corr-{appId}-rule{ruleId}` |

In the Temporal Web UI (`/temporal/`), open `correspondence-{appId}` and the
child workflows are listed with their status and pending timers.

## "What is this application waiting on?"

```bash
curl -s localhost:3000/applications/APP-1001 | jq '{
  status: .referral.status,
  capacityRuns: .referral.capacityCalculations,
  rules: [.rules[] | {ruleId, state: .detail.state, remaining: .detail.summary}]
}'
```

```json
{
  "status": "AWAITING_DOCUMENTS",
  "capacityRuns": 1,
  "rules": [
    {"ruleId": "payslips", "state": "RESOLVED", "remaining": "resolved on Recent payslips, 0m remaining"},
    {"ruleId": "lease-agreement", "state": "WAITING", "remaining": "waiting on Lease agreement for investment property, 36h 12m remaining"}
  ]
}
```

Direct queries, if you prefer the CLI:

```bash
temporal workflow query -w corr-APP-1001-rulelease-agreement --type ruleStatus
temporal workflow query -w correspondence-APP-1001 --type correspondenceStatus
temporal workflow query -w referral-APP-1001 --type referralStatus
```

## Common actions

**A broker sent the document but it went to the wrong place.** Signal the child
directly; the dedupe key can be anything unique.

```bash
temporal workflow signal -w corr-APP-1001-rulepayslips --name documentReceived \
  --input '{"dedupeKey":"manual-1","messageId":"manual","filename":"payslip.pdf",
            "contentType":"application/pdf","sizeBytes":1024,"contentHash":"<sha256>",
            "storageRef":"/var/lib/correspondence/documents/APP-1001/<file>",
            "receivedAt":"2026-04-01T00:00:00Z"}'
```

**Stop waiting on one rule** (the document will never arrive) — settles it as
`NOT_RECEIVED` without disturbing its siblings:

```bash
curl -X POST localhost:3000/applications/APP-1001/rules/lease-agreement/abandon \
  -H 'content-type: application/json' -d '{"reason":"broker confirmed no lease exists"}'
```

**Application withdrawn** — cancels correspondence and cascades to every pending
child, each of which sends a "no longer required" note to the broker:

```bash
curl -X POST localhost:3000/applications/APP-1001/withdraw \
  -H 'content-type: application/json' -d '{"reason":"customer withdrew"}'
```

**Replay a broker email without SMTP** (e.g. from a support ticket attachment):

```bash
curl -X POST localhost:3000/ingest/raw-email \
  -H 'content-type: message/rfc822' --data-binary @message.eml
```

## Reading the outcome

The correspondence result records, per rule:

- `status` — `SATISFIED`, `NOT_RECEIVED`, `REJECTED`, `CANCELLED`
- `duplicateSignalsIgnored` — a rising number means a broker is resending;
  worth checking whether our request emails are landing
- `remindersSent`
- `document` — filename, content hash and storage reference of what satisfied it

`referralSignalled: false` on a correspondence result means the referral
workflow had already closed when the cycle finished. The outcomes are still in
history; the application needs a manual recalculation.

## Things that look like incidents but are not

- **A rule child sitting in `WAITING` for two days.** That is the configured
  wait. `ruleStatus.deadlineAt` says when it ends.
- **A worker restart during a wait.** Timers live on the Temporal server; the
  child resumes on replay with its deadline, reminder count and duplicate
  counters intact. No email is re-sent.
- **Two identical request emails to a broker.** An activity retry whose first
  attempt completed but was not recorded. The idempotency key on the message
  identifies the pair.

## Real incidents

- **`referralSignalled: false` appearing regularly** — referral workflows are
  closing before correspondence finishes. Check the referral's workflow
  execution timeout against the longest configured rule wait.
- **Documents arriving but rules not resolving** — check the ingestion logs for
  `Unroutable attachment` and `No open correspondence workflow`. Both mean
  classification failed and no parent was available to catch the fallback.
- **`REJECTED` outcomes clustering on one rule** — the validation activity is
  rejecting what brokers actually send; check `rejectionReason` in the outcome.
