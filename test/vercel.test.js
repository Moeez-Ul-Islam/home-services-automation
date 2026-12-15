'use strict';
/* Simulates the Vercel serverless deployment locally: api/index.js handler,
   VERCEL=1 (ephemeral /tmp storage, proxy trust, in-request auto-flush),
   production fail-closed secrets, and the cron flush endpoint. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../server/config');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-vercel-'));
const ENV = {
  VERCEL: '1', VERCEL_ENV: 'production', NODE_ENV: 'production',
  DB_PATH: path.join(tmp, 'vercel.db'),
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
  WEBHOOK_API_KEY: 'test-webhook-key-24-chars-minimum',
  ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin-password-123',
  CRON_SECRET: 'test-cron-secret',
};
let server, base, handler;
before(async () => {
  Object.assign(process.env, ENV);
  handler = require('../api/index.js');
  handler.resetForTest();
  server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise(r => server.close(r)));

test('config defaults to ephemeral /tmp storage, proxy trust and auto-flush on Vercel', () => {
  const cfg = loadConfig({ VERCEL: '1', NODE_ENV: 'production',
    SESSION_SECRET: ENV.SESSION_SECRET, WEBHOOK_API_KEY: ENV.WEBHOOK_API_KEY,
    ADMIN_EMAIL: ENV.ADMIN_EMAIL, ADMIN_PASSWORD: ENV.ADMIN_PASSWORD });
  assert.strictEqual(cfg.dbPath, '/tmp/home-services.db');
  assert.strictEqual(cfg.storageMode, 'ephemeral');
  assert.strictEqual(cfg.trustProxy, true);
  assert.strictEqual(cfg.autoFlush, true);
  assert.strictEqual(cfg.serverless, true);
});

test('health honestly reports serverless ephemeral storage', async () => {
  const res = await fetch(base + '/health');
  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.serverless, true);
  assert.strictEqual(json.storageMode, 'ephemeral'); // /tmp DB, as on Vercel
  assert.strictEqual(json.deliveryMode, 'simulated');
});

test('booking auto-flushes its notification in-request (no worker needed)', async () => {
  const body = { customer: 'Vercel Customer', email: 'vercel@example.com', phone: '+1 555 010 7777',
    address: '7 Cloud Lane', zone: 'north', service: 'plumbing',
    description: 'Leaking pipe under the sink', preferredWindow: 'Today' };
  const send = () => fetch(base + '/api/public/leads', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'vercel-booking-0001' },
    body: JSON.stringify(body) });
  const first = await send();
  assert.strictEqual(first.status, 202);
  const jobId = (await first.json()).job.id;
  const dup = await send();
  assert.strictEqual((await dup.json()).duplicate, true);
  // Admin login works (bootstrapped from env) and the confirmation
  // notification was already delivered by auto-flush, not left queued.
  const login = await fetch(base + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ENV.ADMIN_EMAIL, password: ENV.ADMIN_PASSWORD }) });
  assert.strictEqual(login.status, 200);
  const { token } = await login.json();
  const stats = await (await fetch(base + '/api/stats',
    { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(stats.jobs, 1);
  assert.strictEqual(stats.queued, 0);
  const job = await (await fetch(base + '/api/jobs/' + jobId,
    { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.strictEqual(job.job.status, 'SCHEDULED');
});

test('cron flush requires the cron secret', async () => {
  assert.strictEqual((await fetch(base + '/api/cron/flush')).status, 401);
  assert.strictEqual((await fetch(base + '/api/cron/flush',
    { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  const ok = await fetch(base + '/api/cron/flush',
    { headers: { Authorization: 'Bearer ' + ENV.CRON_SECRET } });
  assert.strictEqual(ok.status, 200);
  assert.ok(Array.isArray((await ok.json()).results));
});

test('frontend and demo are reachable through the handler', async () => {
  const home = await fetch(base + '/');
  assert.strictEqual(home.status, 200);
  assert.match(await home.text(), /FixFlow Home Services/);
  const demo = await fetch(base + '/demo.html');
  assert.strictEqual(demo.status, 200);
});
