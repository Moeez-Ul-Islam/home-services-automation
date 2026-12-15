# Production runbook

## What "production ready" means here

| Layer | Implementation |
|---|---|
| Backend | Zero-dependency Node 24 HTTP API (`server/`), structured JSON logs, request IDs, graceful SIGTERM shutdown |
| Database | SQLite in WAL mode with foreign keys, versioned migrations, `UNIQUE(idempotency_key)` and `UNIQUE(invoices.job_id)` making dedupe race-proof. `db/schema.postgres.sql` is the same schema for multi-instance Postgres |
| Auth | scrypt password hashes, HS256 bearer tokens (8h), server-side revocation on logout, roles: admin / dispatcher / technician (own jobs only) / viewer. Webhook intake needs `X-Api-Key` |
| Hardening | Fail-closed config (weak secrets refuse startup), token-bucket rate limits with `Retry-After` (login 10/min/IP + 20/min/account, new leads 60/min/IP + 600/min global + 20/min/contact, idempotent replays on a separate 300/min bucket, global 300/min/IP, concurrency cap `MAX_CONCURRENT_REQUESTS`), 64 KB body cap, security headers, CORS allowlist, no stack traces to clients |
| Delivery | Transactional outbox table. Worker flushes batches of 5 (`BATCH_SIZE`, clamped 1-100) with bounded provider parallelism (`PROVIDER_CONCURRENCY`, default 3), per-notification provider `Idempotency-Key`, provider 429 honored via `Retry-After` without burning retry attempts, exponential backoff with jitter, DLQ after 3 attempts, capped admin replay. Queue saturation (`MAX_QUEUED_NOTIFICATIONS`) sheds new leads with 503 + `Retry-After`; duplicates still succeed Real email via Resend when configured |
| Deployment | `Dockerfile` (non-root, read-only rootfs via compose, healthcheck, `/data` volume), `docker-compose.yml` with optional n8n profile, GitHub Actions CI (69 tests + production boot smoke) |

## Run it

```bash
cp .env.example .env   # fill SESSION_SECRET, WEBHOOK_API_KEY, ADMIN_*
docker compose up -d --build
curl http://localhost:8080/health
```

Without Docker: `npm start` (Node >= 22.5). Tests: `npm test` (20 engine + 49 API, including adversarial grill regressions and the Vercel serverless simulation in `test/vercel.test.js`).

First boot creates the admin from `ADMIN_EMAIL` / `ADMIN_PASSWORD`. Create
dispatcher/technician users with `POST /api/users` as admin. Rotate the
admin password after first login by creating a new admin and deleting the
bootstrap one from the database.

## API quick reference

- `POST /api/leads` — headers `X-Api-Key`, `Idempotency-Key`. Same key + same
  payload returns the existing job; same key + different payload is `409`.
- `POST /api/auth/login` → bearer token. `POST /api/auth/logout` revokes it.
- `GET /api/jobs`, `GET /api/jobs/:id`
- `POST /api/jobs/:id/advance` `{to}` — state machine enforced server-side.
- `POST /api/jobs/:id/complete-invoice` `{laborHours, parts, discountPct}` —
  totals recomputed from the catalog; same-payload retry returns the same invoice, different work details are `409`. `advance`/`approve-invoice`/`mark-paid` retries are idempotent too.
  Total >= $500 or discount > 15% waits for `POST /api/jobs/:id/approve-invoice`.
- `POST /api/jobs/:id/mark-paid`
- `POST /api/outbox/flush`, `POST /api/outbox/replay-dlq`, `GET /api/stats`, `GET /api/audit`

## n8n in production

Import `n8n-workflow.json`, then point its intake at this backend instead of
static data: HTTP Request node to `POST http://app:8080/api/leads` with
`X-Api-Key` and a stable `Idempotency-Key` per form submission. The backend
owns dedupe, pricing, state and the outbox; n8n owns triggers and channels.

## Backups

SQLite file lives on the `app-data` volume. Snapshot it with
`sqlite3 /data/home-services.db ".backup /backup.db"` (WAL-safe) on a cron,
or copy the volume. Test restores before you need them.

## Honest blockers before real customers

1. **Hosting account.** The app is deploy-ready (Docker) but not deployed:
   it needs a host that runs containers with a persistent volume
   (Render, Railway, Fly.io, or any VPS). Serverless-only hosts do not fit
   the SQLite file; use the Postgres schema there instead.
2. **Real email.** Delivery is simulated until a Resend account, API key and
   verified sender domain exist. `/health` reports `deliveryMode` honestly,
   and `REQUIRE_REAL_DELIVERY=true` makes startup fail without it.
   SMS (Twilio) is the same one-node swap in `server/sender.js`.
3. **Payments.** `mark-paid` is manual. Stripe Checkout + webhook should
   drive it, with the webhook verified by signature and idempotent on the
   invoice number.
4. **Domain + TLS.** Put the container behind a reverse proxy / platform TLS
   and set `TRUST_PROXY=true` so rate limiting sees real client IPs.
5. **Price book and tax.** Catalog prices and flat 5% tax are demo values.
   Real tax rules and per-company price books plug into `priceJob`.
6. **Classifier.** Deterministic JavaScript by design (validator/fallback).
   An LLM can fill the classify slot; its output must pass this validation.

## Grill findings fixed 2026-12-15

Adversarial review (invalid data, concurrency, load, auth) found and fixed:
overlapping outbox flushes could double-send (now atomic claim + stale-claim
reclaim), overflow invoice parts produced a NaN total that bypassed the
approval gate, `mark-paid` could skip pending approval, token roles were
stale after demotion/deletion (now read fresh from DB), viewer role could
read all customer PII (now stats only), invalid JSON types returned 500
(now 422), public `/health` leaked business counts, login timing revealed
valid emails, bad numeric config (NaN) was accepted, dashboard rendered
customer fields unescaped, and technicians had no capacity cap
(`MAX_OPEN_JOBS_PER_TECH`, default 10; overflow stays unassigned).
Verified under load: 20 parallel submissions with one idempotency key
create exactly 1 job; lead intake is rate-limited to 60/min/IP by design.

Round 2 (invalid data deep-dive) found and fixed: prototype-key services
(`constructor`, `__proto__`) passed catalog checks via `Object.prototype`
and produced NaN estimates (now own-property checks + service
normalization, so `Plumbing` also works); `advance` could move a job to
INVOICED/PAID with no invoice, approval or payment record (now only
DISPATCHED/IN_PROGRESS/COMPLETED/CANCELLED are manual); JSON null/array
bodies returned 500 on login/users/job actions (now 422); engine invoice
math accepted Infinity/NaN labor and parts (now finite, capped, mirroring
the API); address dedupe missed spacing/punctuation variants (now
normalized); over-long emails and whitespace-only idempotency keys were
accepted; a user could be created with a password login then rejected as
too long. The n8n nodes mirror the same validation, prefix static-data
store keys so `__proto__` keys are plain records, require an explicit
`COMPLETED` status before invoicing, and return real error status codes.
Regression suite: `test/invalid-data.test.js` (49 tests total, all passing).

Round 3 (idempotency, batching, too-many-requests) found and fixed: 429s had
no `Retry-After` and fixed windows allowed 2x boundary bursts (now token
buckets with `Retry-After`/`X-RateLimit-*`); idempotent lead replays burned
the new-lead creation limit, so a client retrying after a timeout could 429
itself (now a separate replay bucket; invalid/conflicting submissions still
burn creation budget); login limits were per-IP only (now per-account too);
bucket-memory eviction cleared every limit at once (now LRU eviction);
`X-Forwarded-For` was trusted as an arbitrary bucket key (now IP-shaped
values only); health checks shared the global bucket (now separate, so a
load balancer cannot 429 a healthy instance); there was no concurrency cap
(now `MAX_CONCURRENT_REQUESTS` sheds with 503); the provider got no
idempotency key, so a crash after provider-accept could double-email (now
the notification id is sent as `Idempotency-Key`); provider 429s burned
retry attempts toward the DLQ and the rest of the batch kept hammering (now
`Retry-After` is honored, attempts are not burned, and the batch defers);
flush/replay were unbounded request storms (batch clamped to 100, replay
capped per call, both endpoints rate-limited); delivery was sequential, so
one slow provider call stalled the batch (now bounded parallelism);
`mark-paid`/`approve-invoice`/`advance` retries returned 409 (now
idempotent); a completion retry with different hours/parts was silently
ignored (now 409); natural dedupe returned full customer PII to any email
(now minimal view unless the email matches); job/invoice ids were 48-bit
(now 64-bit); a locked database returned 500 (now 503 + `Retry-After`).
Verified: 20 parallel same-key submissions create exactly 1 job, 50 parallel
distinct customers all succeed, 70 replays never 429, lead flood 429s with
`Retry-After` while another IP succeeds. Regression suite:
`test/concurrency.test.js` (61 tests total, all passing).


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

## Vercel deployment (free Hobby plan)

`api/index.js` wraps the same HTTP app as a serverless function and
`vercel.json` serves `public/` as static files, rewrites `/api/*`,
`/health`, `/ready` and `/demo.html` to the function, and schedules a
daily cron flush. No card and no paid plan are needed on Hobby.

Required environment variables in the Vercel project (Production):
`SESSION_SECRET` (32+ chars), `WEBHOOK_API_KEY` (24+ chars),
`ADMIN_EMAIL`, `ADMIN_PASSWORD` (12+ chars) and `CRON_SECRET`.
Optional: `RESEND_API_KEY` + `EMAIL_FROM` for real email. `NODE_ENV`,
proxy trust, `/tmp` storage and in-request outbox auto-flush are detected
automatically from the Vercel environment. Deploy by importing this
GitHub repo in Vercel (framework: Other, root directory: repo root), then
verify `/health`, book a test job, retry it to see the duplicate block,
and log in as admin.

### Honest Vercel limitations

- **Storage is ephemeral.** SQLite lives in `/tmp` on one instance. Warm
  requests reuse it, but cold starts, redeploys and parallel instances do
  not share data: jobs, users created in the dashboard and audit history
  can reset, and the admin is re-created from env vars. `/health` reports
  `storageMode: "ephemeral"`. This is a free live demo/pilot, not durable
  production storage. Durable options: Render Starter + disk
  (`render.yaml`), or port the service layer to Postgres
  (`db/schema.postgres.sql`, e.g. Neon free tier) before real customers.
- **No interval worker.** Mutations flush one outbox batch in-request and
  Vercel Cron calls `/api/cron/flush` once a day (Hobby limit), so a
  notification whose retry backoff expires while nobody uses the app can
  wait for the next request or the daily cron. The dashboard Flush button
  also works any time.
- **Rate limits are per instance**, so parallel instances multiply the
  effective limits. A shared store (Redis) is needed for strict limits.
- **Function limits:** 30s max duration is configured; Hobby caps and
  bandwidth/function quotas apply, and the app sleeps when idle (cold
  start on the next visit).
- Real email is still simulated without Resend, and payments are still
  manual, exactly as on Render.
