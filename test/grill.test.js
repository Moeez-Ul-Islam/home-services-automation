'use strict';
/* Adversarial regression tests from the 2026-12-15 grill: invalid types,
   overflow invoice, approval bypass, double-send, stale token role, PII. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { Service } = require('../server/service');
const { createApp } = require('../server/app');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-grill-'));
let server, base, db, service, cfg, adminToken, sendCount = 0;
const lead = o => Object.assign({ customer: 'Jane', email: 'jane@example.com', phone: '+14158672233',
  address: '12 Oak St', zone: 'north', service: 'plumbing', description: 'Kitchen sink is leaking' }, o || {});
async function req(method, p, { token, apiKey, idem, body } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(apiKey ? { 'X-Api-Key': apiKey } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
before(async () => {
  cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: path.join(tmp, 'g.db'),
    SESSION_SECRET: 'test-secret-test-secret-test-secret', WEBHOOK_API_KEY: 'test-webhook-key-123456',
    ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin-password-123' });
  db = openDb(path.join(tmp, 'g.db'));
  service = new Service(db, cfg, async () => { sendCount++; await new Promise(r => setTimeout(r, 50)); return true; });
  server = createApp({ db, cfg, service, log: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  adminToken = (await req('POST', '/api/auth/login', { body: { email: cfg.adminEmail, password: cfg.adminPassword } })).json.token;
});
after(() => new Promise(r => server.close(() => { db.close(); r(); })));

test('invalid lead types are 422, never 500', async () => {
  for (const [i, bad] of [{ customer: { x: 1 } }, { zone: { x: 1 } }, { phone: '++++++++++' },
      { phone: '12345' }, { description: ['a'] }].entries()) {
    const r = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'grill-bad-' + i, body: lead(bad) });
    assert.strictEqual(r.status, 422, JSON.stringify(bad));
  }
  const long = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'k'.repeat(500), body: lead() });
  assert.strictEqual(long.status, 422);
});
test('overflow parts cannot create a NaN invoice or bypass approval', async () => {
  const a = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'grill-life-1', body: lead() });
  const id = a.json.job.id;
  for (const to of ['DISPATCHED', 'IN_PROGRESS', 'COMPLETED'])
    await req('POST', '/api/jobs/' + id + '/advance', { token: adminToken, body: { to } });
  for (const parts of ['nope', [null], [{ name: 'x', qty: 1e308, unitPrice: 1e308 }],
      [{ name: 'x', qty: -1, unitPrice: 5 }], [{ name: 'x', qty: 1, unitPrice: -5 }]]) {
    const r = await req('POST', '/api/jobs/' + id + '/complete-invoice', { token: adminToken, body: { laborHours: 2, parts } });
    assert.strictEqual(r.status, 422, JSON.stringify(parts));
  }
  const big = await req('POST', '/api/jobs/' + id + '/complete-invoice',
    { token: adminToken, body: { laborHours: 2, parts: [{ name: 'Boiler', qty: 1, unitPrice: 900 }] } });
  assert.strictEqual(big.json.needsApproval, true);
  const pay = await req('POST', '/api/jobs/' + id + '/mark-paid', { token: adminToken, body: {} });
  assert.strictEqual(pay.status, 409); // approval gate cannot be skipped
});
test('concurrent flushes never double-send', async () => {
  sendCount = 0;
  const queued = db.prepare("SELECT COUNT(*) c FROM notifications WHERE status='QUEUED'").get().c;
  await Promise.all([service.flushOutbox(10), service.flushOutbox(10), service.flushOutbox(10)]);
  assert.strictEqual(sendCount, queued);
});
test('token role is read fresh from DB; viewer gets no customer PII', async () => {
  await req('POST', '/api/users', { token: adminToken, body: { email: 'd@example.com', password: 'dispatcher-pass-1', role: 'dispatcher' } });
  const tok = (await req('POST', '/api/auth/login', { body: { email: 'd@example.com', password: 'dispatcher-pass-1' } })).json.token;
  db.prepare("UPDATE users SET role='viewer' WHERE email='d@example.com'").run();
  assert.strictEqual((await req('POST', '/api/outbox/flush', { token: tok })).status, 403);
  assert.strictEqual((await req('GET', '/api/jobs', { token: tok })).status, 403);
  db.prepare("DELETE FROM users WHERE email='d@example.com'").run();
  assert.strictEqual((await req('GET', '/api/me', { token: tok })).status, 401);
});
test('public health leaks no business stats; malformed id is 404', async () => {
  const h = await req('GET', '/health');
  assert.strictEqual(h.json.jobs, undefined);
  assert.strictEqual((await req('GET', '/api/jobs/%E0%A4%A', { token: adminToken })).status, 404);
});
test('bad numeric config fails closed in production', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(40),
    WEBHOOK_API_KEY: 'y'.repeat(30), ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'long-password-1',
    APPROVAL_THRESHOLD: 'abc' }), /APPROVAL_THRESHOLD/);
});
