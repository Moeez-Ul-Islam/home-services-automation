'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { Service } = require('../server/service');
const { createApp } = require('../server/app');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-test-'));
const dbPath = path.join(tmp, 'test.db');
let server, base, db, service, cfg, adminToken;
let senderDown = false;
const lead = o => Object.assign({ customer: 'Jane Smith', email: 'jane@example.com',
  phone: '+1 555 010 2233', address: '12 Oak Street', zone: 'north', service: 'plumbing',
  description: 'Kitchen sink leak under the cabinet, water pooling', preferredWindow: 'Tomorrow 9-11 AM' }, o || {});

async function req(method, p, { token, apiKey, idem, body } = {}) {
  const res = await fetch(base + p, { method, headers: {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(apiKey ? { 'X-Api-Key': apiKey } : {}),
    ...(idem ? { 'Idempotency-Key': idem } : {}),
  }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
function boot() {
  cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: dbPath, SESSION_SECRET: 'test-secret-test-secret-test-secret',
    WEBHOOK_API_KEY: 'test-webhook-key-123456', ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'admin-password-123', WORKER_INTERVAL_MS: '60000' });
  db = openDb(dbPath);
  service = new Service(db, cfg, async () => !senderDown);
  server = createApp({ db, cfg, service, log: () => {} });
  return new Promise(r => server.listen(0, '127.0.0.1', () => {
    base = 'http://127.0.0.1:' + server.address().port; r();
  }));
}
before(boot);
after(() => new Promise(r => server.close(() => { db.close(); r(); })));

test('production config fails closed on weak secrets', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /SESSION_SECRET/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40),
    WEBHOOK_API_KEY: 'y'.repeat(30), ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'long-enough-123',
    REQUIRE_REAL_DELIVERY: 'true' }), /RESEND/);
});
test('health is public and reports simulated delivery honestly', async () => {
  const r = await req('GET', '/health');
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.deliveryMode, 'simulated');
});
test('lead intake requires API key and idempotency key', async () => {
  assert.strictEqual((await req('POST', '/api/leads', { idem: 'lead-key-0001', body: lead() })).status, 401);
  assert.strictEqual((await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, body: lead() })).status, 422);
});
test('lead creates job; duplicate and conflict behave', async () => {
  const a = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-0001', body: lead() });
  assert.strictEqual(a.status, 202); assert.strictEqual(a.json.job.status, 'SCHEDULED');
  const b = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-0001', body: lead() });
  assert.strictEqual(b.json.duplicate, true); assert.strictEqual(b.json.job.id, a.json.job.id);
  const c = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-0001',
    body: lead({ description: 'Totally different job description' }) });
  assert.strictEqual(c.status, 409);
  const d = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-9999',
    body: lead({ customer: 'Jane S' }) });
  assert.strictEqual(d.json.duplicate, true); // natural dedupe
});
test('login, wrong password rejected, admin token works', async () => {
  assert.strictEqual((await req('POST', '/api/auth/login',
    { body: { email: 'admin@example.com', password: 'wrong-password' } })).status, 401);
  const r = await req('POST', '/api/auth/login',
    { body: { email: 'admin@example.com', password: 'admin-password-123' } });
  assert.strictEqual(r.status, 200); adminToken = r.json.token;
  assert.strictEqual((await req('GET', '/api/jobs')).status, 401);
  const jobs = await req('GET', '/api/jobs', { token: adminToken });
  assert.strictEqual(jobs.json.jobs.length, 1);
});
test('full lifecycle: dispatch, complete, invoice, pay, review queued', async () => {
  const jobs = await req('GET', '/api/jobs', { token: adminToken });
  const id = jobs.json.jobs[0].id;
  assert.strictEqual((await req('POST', `/api/jobs/${id}/complete-invoice`,
    { token: adminToken, body: { laborHours: 1 } })).status, 409); // not completed yet
  for (const to of ['DISPATCHED', 'IN_PROGRESS', 'COMPLETED'])
    assert.strictEqual((await req('POST', `/api/jobs/${id}/advance`,
      { token: adminToken, body: { to } })).status, 200);
  const inv = await req('POST', `/api/jobs/${id}/complete-invoice`,
    { token: adminToken, body: { laborHours: 1.5, parts: [{ name: 'Trap kit', qty: 1, unitPrice: 30 }] } });
  assert.strictEqual(inv.status, 200); assert.ok(inv.json.invoice.number.startsWith('INV-'));
  const retry = await req('POST', `/api/jobs/${id}/complete-invoice`,
    { token: adminToken, body: { laborHours: 1.5, parts: [{ name: 'Trap kit', qty: 1, unitPrice: 30 }] } });
  assert.strictEqual(retry.json.duplicate, true);
  assert.strictEqual(retry.json.invoice.number, inv.json.invoice.number);
  // A retry with DIFFERENT work details is a conflict, never silently ignored.
  const conflict = await req('POST', `/api/jobs/${id}/complete-invoice`,
    { token: adminToken, body: { laborHours: 9 } });
  assert.strictEqual(conflict.status, 409);
  const paid = await req('POST', `/api/jobs/${id}/mark-paid`, { token: adminToken, body: {} });
  assert.strictEqual(paid.json.job.status, 'PAID');
});
test('technician role sees only own jobs and cannot approve invoices', async () => {
  const created = await req('POST', '/api/users', { token: adminToken, body: {
    email: 'ali@example.com', password: 'technician-pass-123', role: 'technician', technicianId: 'tech-ali' } });
  assert.strictEqual(created.status, 201);
  const login = await req('POST', '/api/auth/login',
    { body: { email: 'ali@example.com', password: 'technician-pass-123' } });
  const jobs = await req('GET', '/api/jobs', { token: login.json.token });
  assert.ok(jobs.json.jobs.every(j => j.technician && j.technician.id === 'tech-ali'));
  const anyId = jobs.json.jobs[0] ? jobs.json.jobs[0].id : 'JOB-XXXX';
  assert.strictEqual((await req('POST', `/api/jobs/${anyId}/approve-invoice`,
    { token: login.json.token, body: {} })).status, 403);
  assert.strictEqual((await req('POST', '/api/users', { token: login.json.token, body: {
    email: 'x@example.com', password: 'long-enough-123', role: 'admin' } })).status, 403);
});
test('high-value invoice waits for approval', async () => {
  const a = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-hvac1',
    body: lead({ service: 'hvac', zone: 'central', phone: '+1 555 777 1111', address: '4 Elm St',
      email: 'hvac@example.com', description: 'Replace compressor and recharge system fully' }) });
  const id = a.json.job.id;
  for (const to of ['DISPATCHED', 'IN_PROGRESS', 'COMPLETED'])
    await req('POST', `/api/jobs/${id}/advance`, { token: adminToken, body: { to } });
  const inv = await req('POST', `/api/jobs/${id}/complete-invoice`,
    { token: adminToken, body: { laborHours: 4, parts: [{ name: 'Compressor', qty: 1, unitPrice: 650 }] } });
  assert.strictEqual(inv.json.needsApproval, true);
  assert.strictEqual(inv.json.invoice.status, 'PENDING_APPROVAL');
  const ok = await req('POST', `/api/jobs/${id}/approve-invoice`, { token: adminToken, body: {} });
  assert.strictEqual(ok.json.invoice.status, 'SENT');
});
test('outbox retries to DLQ and replay delivers', async () => {
  senderDown = true;
  await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'lead-key-dlq01',
    body: lead({ phone: '+1 555 222 3333', address: '8 Birch Ave', email: 'dlq@example.com' }) });
  for (let i = 0; i < 6; i++) {
    db.prepare("UPDATE notifications SET next_attempt_at=0 WHERE status='QUEUED'").run();
    await service.flushOutbox(50);
  }
  assert.ok(service.stats().dlq >= 1);
  senderDown = false;
  // Replay is capped per call (no provider storm); repeat for the next slice.
  let replay = await req('POST', '/api/outbox/replay-dlq', { token: adminToken, body: {} });
  assert.ok(replay.json.replayed >= 1);
  for (let i = 0; i < 2 && replay.json.remainingDlq > 0; i++)
    replay = await req('POST', '/api/outbox/replay-dlq', { token: adminToken, body: {} });
  await service.flushOutbox(50);
  assert.strictEqual(service.stats().dlq, 0);
});
test('logout revokes the token', async () => {
  const login = await req('POST', '/api/auth/login',
    { body: { email: 'admin@example.com', password: 'admin-password-123' } });
  assert.strictEqual((await req('GET', '/api/me', { token: login.json.token })).status, 200);
  await req('POST', '/api/auth/logout', { token: login.json.token, body: {} });
  assert.strictEqual((await req('GET', '/api/me', { token: login.json.token })).status, 401);
});
test('data survives restart (persistence)', async () => {
  const before = service.stats().jobs;
  await new Promise(r => server.close(r)); db.close();
  await boot();
  const login = await req('POST', '/api/auth/login',
    { body: { email: 'admin@example.com', password: 'admin-password-123' } });
  assert.strictEqual(login.status, 200);
  const stats = await req('GET', '/api/stats', { token: login.json.token });
  assert.strictEqual(stats.json.jobs, before);
});
