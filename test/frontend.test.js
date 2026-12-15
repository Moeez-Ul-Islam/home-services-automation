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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-frontend-'));
let server, base, db;
before(async () => {
  const cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: path.join(tmp, 'test.db') });
  db = openDb(cfg.dbPath);
  server = createApp({ db, cfg, service: new Service(db, cfg, async () => true), log: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise(r => server.close(() => { db.close(); r(); })));

test('production frontend and assets are served with CSP', async () => {
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  assert.match(await home.text(), /FixFlow Home Services/);
  assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
  for (const asset of ['/app.css', '/app.js', '/favicon.svg']) {
    const res = await fetch(base + asset);
    assert.strictEqual(res.status, 200, asset);
  }
});
test('public services and booking are duplicate-safe without exposing PII', async () => {
  const services = await (await fetch(base + '/api/public/services')).json();
  assert.ok(services.services.some(s => s.id === 'plumbing' && s.startingPrice > 0));
  const body = { customer: 'Public Customer', email: 'public@example.com', phone: '+1 415 867 9999',
    address: '99 Pine Street', zone: 'north', service: 'plumbing',
    description: 'Burst pipe flooding the kitchen floor', preferredWindow: 'Today' };
  const send = () => fetch(base + '/api/public/leads', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'public-booking-0001' },
    body: JSON.stringify(body) });
  const first = await send(); const firstJson = await first.json();
  assert.strictEqual(first.status, 202);
  assert.strictEqual(firstJson.job.status, 'SCHEDULED');
  assert.strictEqual(firstJson.job.email, undefined);
  const second = await send(); const secondJson = await second.json();
  assert.strictEqual(secondJson.duplicate, true);
  assert.strictEqual(secondJson.job.id, firstJson.job.id);
});
test('public booking honeypot and invalid data are rejected', async () => {
  const res = await fetch(base + '/api/public/leads', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'public-booking-spam' },
    body: JSON.stringify({ website: 'spam.example' }) });
  assert.strictEqual(res.status, 422);
});
test('public booking rejects fake phone and junk data with 422', async () => {
  const good = { customer: 'Public Customer', email: 'public2@example.com',
    phone: '+1 415 867 9998', address: '99 Pine Street', zone: 'north',
    service: 'plumbing', description: 'Burst pipe flooding the kitchen floor',
    preferredWindow: 'Today' };
  let n = 0;
  for (const bad of [{ phone: '1111111111' }, { phone: '1234567890' },
      { phone: '03201234567' }, { customer: '12345' }, { email: 'not-an-email' },
      { address: 'x' }, { description: 'leak' }]) {
    const res = await fetch(base + '/api/public/leads', { method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'Idempotency-Key': 'public-junk-' + (++n) },
      body: JSON.stringify({ ...good, ...bad }) });
    assert.strictEqual(res.status, 422, JSON.stringify(bad));
  }
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /\/engine\.js/);
  const appJs = await (await fetch(base + '/app.js')).text();
  assert.match(appJs, /HomeServicesEngine\.validateLead/);
});

test('first paint needs no API: seeded services match the catalog', async () => {
  const { CATALOG, priceJob } = require('../engine.js');
  const home = await (await fetch(base + '/')).text();
  assert.doesNotMatch(home, /class="skeleton"/);
  for (const [id, c] of Object.entries(CATALOG)) {
    const price = '$' + priceJob(id, 1, [], 0, 0.05).total.toFixed(2);
    assert.ok(home.includes(`data-service-card="${id}"`), id + ' card seeded');
    assert.ok(home.includes(price), id + ' seed price ' + price);
    assert.ok(home.includes(`<option value="${id}">`), id + ' option seeded');
  }
  // Versioned assets so immutable caching never serves a stale UI.
  assert.match(home, /\/app\.css\?v=\d+/);
  assert.match(home, /\/app\.js\?v=\d+/);
  assert.match(home, /\/engine\.js\?v=\d+/);
  const css = await fetch(base + '/app.css?v=3');
  assert.match(css.headers.get('cache-control'), /immutable/);
});
test('no inline event handlers: CSP script-src self would block them', async () => {
  const home = await (await fetch(base + '/')).text();
  const appJs = await (await fetch(base + '/app.js')).text();
  // Inline onclick= attributes are dead under script-src 'self'; this is
  // what broke the staff login and job dialog close buttons.
  assert.doesNotMatch(home, /\son\w+\s*=/i);
  assert.doesNotMatch(appJs, /onclick\s*=\s*"/);
  assert.match(home, /id="loginClose"/);
  assert.match(appJs, /\$\('#loginClose'\)\.addEventListener\('click'/);
  assert.match(appJs, /data-close-dialog/);
});
test('vercel serves engine.js from CDN, not the serverless function', () => {
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.match(v.buildCommand, /cp engine\.js public\/engine\.js/);
  assert.ok(!v.rewrites.some(r => r.source === '/engine.js'));
  const rule = v.headers.find(h => h.source.includes('engine.js'));
  assert.match(rule.headers[0].value, /immutable/);
});

test('dashboard is one request and admin token survives a fresh ephemeral DB', async () => {
  // Simulate two serverless instances with separate empty databases sharing
  // only env secrets: login on instance A, dashboard on instance B must not
  // say "Authentication required" (the live bug: 0 jobs + auth error).
  const mk = async name => {
    const cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: path.join(tmp, name),
      SESSION_SECRET: 'shared-session-secret-at-least-32-chars',
      ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD: 'boss-password-123' });
    const d = openDb(cfg.dbPath);
    const srv = createApp({ db: d, cfg, service: new Service(d, cfg, async () => true), log: () => {} });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    return { srv, d, url: 'http://127.0.0.1:' + srv.address().port };
  };
  const a = await mk('inst-a.db'), b = await mk('inst-b.db');
  try {
    const login = await fetch(a.url + '/api/auth/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'boss@example.com', password: 'boss-password-123' }) });
    assert.strictEqual(login.status, 200);
    const { token } = await login.json();
    const dash = await fetch(b.url + '/api/dashboard',
      { headers: { Authorization: 'Bearer ' + token } });
    assert.strictEqual(dash.status, 200);
    const json = await dash.json();
    assert.ok(Array.isArray(json.jobs));
    assert.strictEqual(typeof json.stats.jobs, 'number');
    // Frontend must use the single dashboard endpoint, not parallel calls,
    // and must clear the status filter after invoice generation.
    const appJs = await (await fetch(base + '/app.js')).text();
    assert.match(appJs, /api\('\/api\/dashboard'\)/);
    assert.doesNotMatch(appJs, /Promise\.all\(\[\s*user\.role/);
    assert.match(appJs, /Invoice generated\.'\);\s*\n\s*\$\('#statusFilter'\)\.value = '';/);
  } finally {
    await new Promise(r => a.srv.close(r)); a.d.close();
    await new Promise(r => b.srv.close(r)); b.d.close();
  }
});
