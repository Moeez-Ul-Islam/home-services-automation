# Home Services: Lead to Job to Invoice (n8n)

Built for the businesses that actually run on dispatch: plumbing, HVAC,
electrical, cleaning and handyman companies. A customer requests a service.
The workflow qualifies the lead, assigns the right technician, schedules the
job, and after completion generates and sends the invoice.

**Live demo:** https://moeez-ul-islam.github.io/home-services-automation/

## Flow

1. **Lead intake webhook** with validation. Bad data is rejected with `422`.
2. **Classify** service, urgency (emergency / high / normal), lead score and
   SLA (emergency 2h, high 8h). Production puts an LLM in this slot. The
   deterministic classifier stays as validator and fallback.
3. **Idempotency.** Every request carries an `Idempotency-Key`.
   Same key and same payload returns the existing job. Same key with a
   different payload is `409`. A resent form with a new key is still caught
   by natural dedupe on phone + address + service while a job is open.
4. **Technician assignment.** Skill match first, then same zone (less
   travel), then least loaded, then rating.
5. **State machine.** `NEW → QUALIFIED → SCHEDULED → DISPATCHED →
   IN_PROGRESS → COMPLETED → INVOICED → PAID`. Invalid jumps are rejected.
   An invoice can never be created before the job is completed.
6. **Server-side pricing.** Callout fee, labor rate and tax come from the
   catalog inside the workflow. A total sent by the client is never trusted.
7. **Human approval gate.** Invoices of $500 or more, or discounts over
   15%, wait for a human before sending.
8. **Batching.** Confirmations, on-the-way, invoice and review messages
   queue and flush in batches of 5, or every minute by schedule trigger.
9. **Retries with exponential backoff and jitter**, then a **dead letter
   queue** with replay. One bad address never blocks the batch.
10. **Payment closes the loop.** Marking paid frees the technician and
    queues a review request. Every step lands in the audit log.

## Files

| File | What it is |
|---|---|
| `n8n-workflow.json` | Importable n8n workflow (19 nodes, 2 webhooks + schedule) |
| `build_workflow.py` | Generator that builds the workflow JSON |
| `engine.js` | Same logic as a tested JavaScript engine (browser + Node) |
| `engine.test.js` | 20 tests: dedupe, conflict, assignment, state machine, approval, batching, retries, DLQ |
| `index.html` | Interactive dashboard demo using `engine.js` |

## Run the tests

```bash
node engine.test.js
# 20/20 tests passed
```

## Import into n8n

1. **Workflows → Import from File**, pick `n8n-workflow.json`, activate it.
2. Send a lead:

```bash
curl -X POST https://your-n8n.example/webhook/home-services-lead \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: lead-2026-0001" \
  -d '{
    "customer": "Jane Smith", "email": "jane@example.com",
    "phone": "+1 555 010 2233", "address": "12 Oak Street",
    "zone": "north", "service": "plumbing",
    "description": "Kitchen sink leak, water pooling",
    "preferredWindow": "Tomorrow 9-11 AM"
  }'
```

Send it again and the same job returns with `duplicate: true`. Complete the
job through the `home-services-complete` webhook with labor hours and parts,
and the invoice is calculated, gated if high value, and queued for delivery.

## Honest limits of this demo

- Sample data. Delivery provider is simulated. In production the delivery
  Code node becomes a real email/SMS/HTTP node with the same retry settings.
- Classifier is deterministic JavaScript so it runs with no API key. An LLM
  can fill the same slot, with this code verifying its output.
- Idempotency store and queue use n8n static data. Production moves them to
  Postgres: `UNIQUE` on `idempotency_key` for race-proof dedupe, queue
  claimed with `SELECT ... FOR UPDATE SKIP LOCKED`.
- Flat 5% tax and a fixed price catalog in the demo. Real tax rules and
  price books plug into the same nodes.

## Stack

n8n, JavaScript, webhooks, schedule triggers, GitHub Pages.
