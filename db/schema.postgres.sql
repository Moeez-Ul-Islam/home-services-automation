-- Postgres version of the production schema, for multi-instance scale-out.
-- The default deployment uses SQLite (WAL) with the identical tables and
-- UNIQUE constraints; move here when running more than one app instance.
-- Outbox claiming then becomes: SELECT ... FOR UPDATE SKIP LOCKED.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','dispatcher','technician','viewer')),
  technician_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, exp BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS technicians (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, skills JSONB NOT NULL,
  zone TEXT NOT NULL, rating REAL NOT NULL DEFAULT 5, active BOOLEAN NOT NULL DEFAULT true);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL,
  customer TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, phone_norm TEXT NOT NULL,
  address TEXT NOT NULL, address_norm TEXT NOT NULL, zone TEXT NOT NULL,
  description TEXT NOT NULL, service TEXT NOT NULL, urgency TEXT NOT NULL,
  score INTEGER NOT NULL, sla_hours INTEGER NOT NULL, preferred_window TEXT NOT NULL,
  technician_id TEXT REFERENCES technicians(id),
  status TEXT NOT NULL, estimate_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_jobs_natural ON jobs(phone_norm, address_norm, service, status);
CREATE INDEX IF NOT EXISTS idx_jobs_tech ON jobs(technician_id, status);
CREATE TABLE IF NOT EXISTS job_history (
  id BIGSERIAL PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
  to_status TEXT NOT NULL, actor TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS invoices (
  number TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  customer TEXT NOT NULL, email TEXT NOT NULL, service TEXT NOT NULL,
  labor_hours REAL NOT NULL, parts_json JSONB NOT NULL, discount_pct REAL NOT NULL,
  totals_json JSONB NOT NULL, status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), kind TEXT NOT NULL,
  recipient TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'QUEUED',
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at BIGINT NOT NULL DEFAULT 0,
  last_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ);
CREATE INDEX IF NOT EXISTS idx_notif_due ON notifications(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS audit_events (
  id BIGSERIAL PRIMARY KEY, type TEXT NOT NULL, message TEXT NOT NULL,
  job_id TEXT, actor TEXT, at TIMESTAMPTZ NOT NULL DEFAULT now());
