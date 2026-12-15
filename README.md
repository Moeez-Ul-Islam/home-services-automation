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
| `server/` | Production backend: API, auth, database, outbox worker |
| `test/production.test.js` | API integration tests (auth, RBAC, idempotency, DLQ, persistence) |
| `Dockerfile`, `docker-compose.yml` | Production deployment |
| `PRODUCTION.md` | Runbook, API reference, blockers |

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

Before exposing either webhook beyond a demo, enable **Header Auth** on both
webhook nodes in n8n (or point them at the production backend, which already
requires `X-Api-Key`). The completion webhook can invoice a job, so it must
never be public and unauthenticated.

## Production backend

The demo above is sample data in the browser. The production system is in
`server/`: a zero-dependency Node API with a real database (SQLite WAL,
Postgres schema included), scrypt + bearer-token auth with roles
(admin/dispatcher/technician/viewer), API-key webhook intake, a transactional
outbox worker with batching, backoff and DLQ replay, rate limiting, and
fail-closed configuration. Docker + compose + CI included.

```bash
npm test          # 20 engine + 49 API/adversarial tests
cp .env.example .env && docker compose up -d --build
```

Full runbook, API reference and honest blockers: [PRODUCTION.md](PRODUCTION.md).

## Honest limits

- Delivery is simulated until a Resend key and verified sender domain are
  configured. `/health` reports the mode; it is never silently claimed sent.
- Classifier is deterministic JavaScript so it runs with no API key. An LLM
  can fill the same slot, with this code verifying its output.
- The n8n workflow JSON on its own uses static data. In production it calls
  this backend, which owns dedupe, pricing, state and the outbox.
- Flat 5% tax and a fixed price catalog. Real tax rules and price books plug
  into the same pricing function.

## Stack

n8n, JavaScript, webhooks, schedule triggers, GitHub Pages.


## Render deployment

The production frontend is served by the backend at `/`. It includes public
booking, staff login and the operations dashboard. `render.yaml` defines a
Docker web service with a persistent disk mounted at `/data`, generated
secrets, a health check and production environment settings.

Deploy from Render with **New > Blueprint**, connect this GitHub repository,
enter `ADMIN_EMAIL` and a strong `ADMIN_PASSWORD` when prompted, then apply.
The Starter plan is used because persistent disks are not available on the
free web-service plan. After deployment, verify `/health`, book a test job,
log in as admin and confirm the job appears in the dashboard.

Real email remains simulated until `RESEND_API_KEY` and a verified
`EMAIL_FROM` sender are added in Render. Payments remain manual until a
payment provider webhook is connected.

## Vercel deployment (free)

The frontend and backend also run on Vercel's free Hobby plan, no card
needed: `public/` is served statically and `api/index.js` runs the same
backend as a serverless function (see `vercel.json`). Set
`SESSION_SECRET`, `WEBHOOK_API_KEY`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` and
`CRON_SECRET` in the Vercel project, then deploy this repo.

Honest limit: on Vercel the SQLite database is ephemeral (`/tmp`), so
data resets on cold starts/redeploys and instances do not share state.
It is a live demo/pilot deployment. For durable data use the Render
blueprint above or port to Postgres. Full details in
[PRODUCTION.md](PRODUCTION.md).
