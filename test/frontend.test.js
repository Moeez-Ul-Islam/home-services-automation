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
