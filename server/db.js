'use strict';
/* Persistence layer. Default: SQLite (built into Node >= 22.5) in WAL mode
   with foreign keys on. Single-node production is fully supported this way.
   For multi-instance scale-out, db/schema.postgres.sql carries the same
   schema for Postgres; the UNIQUE constraints below are what make
   idempotency race-proof in either database. */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const MIGRATIONS = [`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','dispatcher','technician','viewer')),
  technician_id TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS technicians (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, skills TEXT NOT NULL,
  zone TEXT NOT NULL, rating REAL NOT NULL DEFAULT 5, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL,
  customer TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, phone_norm TEXT NOT NULL,
  address TEXT NOT NULL, address_norm TEXT NOT NULL, zone TEXT NOT NULL,
  description TEXT NOT NULL, service TEXT NOT NULL, urgency TEXT NOT NULL,
  score INTEGER NOT NULL, sla_hours INTEGER NOT NULL, preferred_window TEXT NOT NULL,
  technician_id TEXT REFERENCES technicians(id),
  status TEXT NOT NULL, estimate_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_natural ON jobs(phone_norm, address_norm, service, status);
CREATE INDEX IF NOT EXISTS idx_jobs_tech ON jobs(technician_id, status);
CREATE TABLE IF NOT EXISTS job_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id),
  to_status TEXT NOT NULL, actor TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS invoices (
  number TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  customer TEXT NOT NULL, email TEXT NOT NULL, service TEXT NOT NULL,
  labor_hours REAL NOT NULL, parts_json TEXT NOT NULL, discount_pct REAL NOT NULL,
  totals_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), kind TEXT NOT NULL,
  recipient TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'QUEUED',
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, created_at TEXT NOT NULL, sent_at TEXT);
CREATE INDEX IF NOT EXISTS idx_notif_due ON notifications(status, next_attempt_at);
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, message TEXT NOT NULL,
  job_id TEXT, actor TEXT, at TEXT NOT NULL);
`,
`ALTER TABLE notifications ADD COLUMN claimed_at INTEGER;`,
];

const SEED_TECHS = [
  ['tech-ali', 'Ali Raza', ['plumbing', 'handyman'], 'north', 4.9],
  ['tech-sara', 'Sara Khan', ['hvac', 'electrical'], 'central', 4.8],
  ['tech-omar', 'Omar Farooq', ['electrical', 'handyman'], 'south', 4.7],
  ['tech-mia', 'Mia Chen', ['cleaning', 'handyman'], 'central', 5.0],
  ['tech-john', 'John Miller', ['plumbing', 'hvac'], 'north', 4.6],
];

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map(r => r.version));
  MIGRATIONS.forEach((sql, i) => {
    if (applied.has(i + 1)) return;
    db.exec('BEGIN'); try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?,?)').run(i + 1, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });
  const ins = db.prepare('INSERT OR IGNORE INTO technicians(id,name,skills,zone,rating) VALUES (?,?,?,?,?)');
  SEED_TECHS.forEach(t => ins.run(t[0], t[1], JSON.stringify(t[2]), t[3], t[4]));
  return db;
}
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}
module.exports = { openDb, tx };
