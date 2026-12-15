'use strict';
/* Grill round 3: idempotency under concurrency, batching/provider storms,
   rate limits (429 + Retry-After), backpressure. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { Service } = require('../server/service');
const { createApp } = require('../server/app');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-conc-'));
let server, base, db, service, cfg, adminToken;
let senderMode = 'ok'; const senderKeys = []; let senderCalls = 0;
const lead = o => Object.assign({ customer: 'Jane', email: 'jane@example.com', phone: '+14158672233',
  address: '12 Oak St', zone: 'north', service: 'plumbing', description: 'Kitchen sink is leaking' }, o || {});
async function req(method, p, { token, apiKey, idem, body, ip } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(apiKey ? { 'X-Api-Key': apiKey } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}),
    ...(ip ? { 'X-Forwarded-For': ip } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, headers: res.headers, json: await res.json().catch(() => ({})) };
}
const postLead = (idem, body, ip) => req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem, body, ip });

before(async () => {
  cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: path.join(tmp, 'c.db'), TRUST_PROXY: 'true',
    SESSION_SECRET: 'test-secret-test-secret-test-secret', WEBHOOK_API_KEY: 'test-webhook-key-123456',
    ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin-password-123' });
  db = openDb(path.join(tmp, 'c.db'));
  service = new Service(db, cfg, async ({ idempotencyKey }) => {
    senderCalls++; senderKeys.push(idempotencyKey);
    if (senderMode === 'slow') await new Promise(r => setTimeout(r, 250));
    if (senderMode === 'throttle') {
      const e = new Error('Resend HTTP 429'); e.status = 429; e.retryAfterMs = 60000; throw e;
    }
    return true;
  });
  server = createApp({ db, cfg, service, log: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  adminToken = (await req('POST', '/api/auth/login',
    { body: { email: cfg.adminEmail, password: cfg.adminPassword }, ip: '10.0.0.1' })).json.token;
});
after(() => new Promise(r => server.close(() => { db.close(); r(); })));

test('20 parallel submissions, one idempotency key: exactly 1 job', async () => {
  const rs = await Promise.all(Array.from({ length: 20 }, () =>
    postLead('conc-same-key-1', lead(), '10.0.1.1')));
  assert.strictEqual(rs.filter(r => r.status === 202).length, 1);
  assert.strictEqual(rs.filter(r => r.status === 200 && r.json.duplicate).length, 19);
  assert.strictEqual(new Set(rs.map(r => r.json.job.id)).size, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM jobs').get().c, 1);
});

test('50 parallel distinct customers: all accepted, no 500s', async () => {
  const rs = await Promise.all(Array.from({ length: 50 }, (_, i) =>
    postLead('conc-distinct-' + i, lead({ email: 'c' + i + '@example.com',
      phone: '+1415867' + String(1000 + i), address: i + ' Pine St' }), '10.0.2.1')));
  assert.ok(rs.every(r => r.status === 202), rs.map(r => r.status).join(','));
  assert.strictEqual(new Set(rs.map(r => r.json.job.id)).size, 50);
});

test('idempotent replays do not burn the new-lead creation limit', async () => {
  const first = await postLead('conc-replay-1', lead({ email: 'r@example.com',
    phone: '+14158673333', address: '3 Replay Rd' }), '10.0.3.1');
  assert.strictEqual(first.status, 202);
  for (let i = 0; i < 70; i++) {
    const r = await postLead('conc-replay-1', lead({ email: 'r@example.com',
      phone: '+14158673333', address: '3 Replay Rd' }), '10.0.3.1');
    assert.strictEqual(r.status, 200, 'replay ' + i);
    assert.strictEqual(r.json.duplicate, true);
  }
});

test('new-lead flood gets 429 with Retry-After; another IP is unaffected', async () => {
  let last;
  for (let i = 0; i < 65; i++) {
    last = await postLead('conc-flood-' + i, lead({ email: 'f' + i + '@example.com',
      phone: '+1415867' + String(1000 + i), address: i + ' Flood Ave' }), '10.0.4.1');
    if (last.status === 429) break;
  }
  assert.strictEqual(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
  assert.strictEqual(last.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(last.json.retryAfterSec >= 1);
  const other = await postLead('conc-other-ip-1', lead({ email: 'o@example.com',
    phone: '+14158675555', address: '5 Other St' }), '10.0.4.2');
  assert.strictEqual(other.status, 202);
});

test('login guessing is limited per account across IPs', async () => {
  let last;
  for (let i = 0; i < 21; i++) {
    last = await req('POST', '/api/auth/login',
      { body: { email: 'victim@example.com', password: 'wrong-password' }, ip: '10.1.0.' + i });
  }
  assert.strictEqual(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
});

test('natural dedupe does not leak PII to a different email', async () => {
  const r = await postLead('conc-pii-1', lead({ customer: 'Mallory', email: 'mallory@example.com' }), '10.0.5.1');
  assert.strictEqual(r.json.duplicate, true);
  assert.strictEqual(r.json.job.email, undefined);
  assert.strictEqual(r.json.job.phone, undefined);
  assert.strictEqual(r.json.job.address, undefined);
});

test('advance / approve / mark-paid retries are idempotent', async () => {
  const a = await postLead('conc-life-1', lead({ email: 'life@example.com',
    phone: '+14158676666', address: '6 Life Ln', service: 'hvac', zone: 'central' }), '10.0.6.1');
  const id = a.json.job.id;
  for (const to of ['DISPATCHED', 'DISPATCHED', 'IN_PROGRESS', 'COMPLETED']) {
    const r = await req('POST', '/api/jobs/' + id + '/advance', { token: adminToken, body: { to }, ip: '10.0.6.2' });
    assert.strictEqual(r.status, 200, to);
  }
  const inv = await req('POST', '/api/jobs/' + id + '/complete-invoice',
    { token: adminToken, body: { laborHours: 4, parts: [{ name: 'Compressor', qty: 1, unitPrice: 650 }] }, ip: '10.0.6.2' });
  assert.strictEqual(inv.json.needsApproval, true);
  for (let i = 0; i < 2; i++) {
    const ok = await req('POST', '/api/jobs/' + id + '/approve-invoice', { token: adminToken, body: {}, ip: '10.0.6.2' });
    assert.strictEqual(ok.status, 200); assert.strictEqual(ok.json.invoice.status, 'SENT');
  }
  for (let i = 0; i < 2; i++) {
    const paid = await req('POST', '/api/jobs/' + id + '/mark-paid', { token: adminToken, body: {}, ip: '10.0.6.2' });
    assert.strictEqual(paid.status, 200); assert.strictEqual(paid.json.job.status, 'PAID');
  }
  const reviews = db.prepare(
    "SELECT COUNT(*) c FROM notifications WHERE job_id=? AND kind='review-request'").get(id).c;
  assert.strictEqual(reviews, 1); // retry did not queue a second review request
});

test('provider 429: batch stops, no retry attempts burned, Retry-After honored', async () => {
  db.prepare("UPDATE notifications SET status='SENT' WHERE status IN ('QUEUED','SENDING')").run();
  const jobId = db.prepare('SELECT id FROM jobs LIMIT 1').get().id;
  const ins = db.prepare(`INSERT INTO notifications(id,job_id,kind,recipient,body,status,attempts,next_attempt_at,created_at)
    VALUES (?,?, 'confirmation','x@example.com','hi','QUEUED',0,0,?)`);
  for (let i = 0; i < 5; i++) ins.run('NTF-THROTTLE-' + i, jobId, new Date().toISOString());
  senderMode = 'throttle'; senderCalls = 0;
  const results = await service.flushOutbox(5);
  senderMode = 'ok';
  assert.ok(senderCalls <= cfg.providerConcurrency, 'calls=' + senderCalls);
  assert.ok(results.some(r => r.throttled && r.retryInMs >= 60000));
  const rows = db.prepare("SELECT * FROM notifications WHERE id LIKE 'NTF-THROTTLE-%'").all();
  assert.ok(rows.every(r => r.status === 'QUEUED' && r.attempts === 0));
});

test('flush batch is clamped and provider gets per-notification idempotency keys', async () => {
  const jobId = db.prepare('SELECT id FROM jobs LIMIT 1').get().id;
  const ins = db.prepare(`INSERT INTO notifications(id,job_id,kind,recipient,body,status,attempts,next_attempt_at,created_at)
    VALUES (?,?, 'confirmation','x@example.com','hi','QUEUED',0,0,?)`);
  for (let i = 0; i < 105; i++) ins.run('NTF-BULK-' + i, jobId, new Date().toISOString());
  senderKeys.length = 0;
  const results = await service.flushOutbox(100000);
  assert.strictEqual(results.length, 100);
  assert.strictEqual(new Set(senderKeys).size, 100);
  assert.ok(senderKeys.every(k => typeof k === 'string' && k.startsWith('NTF-')));
});

test('DLQ replay is capped per call', async () => {
  db.prepare("UPDATE notifications SET status='FAILED_DLQ' WHERE id LIKE 'NTF-BULK-%'").run();
  const beforeDlq = service.stats().dlq;
  const replayed = service.replayDlq('admin@example.com');
  assert.strictEqual(replayed, cfg.batchSize);
  assert.strictEqual(service.stats().dlq, beforeDlq - cfg.batchSize);
});

test('queue saturation: new leads get 503 + Retry-After, duplicates still succeed', async () => {
  const saved = cfg.maxQueuedNotifications;
  cfg.maxQueuedNotifications = 5;
  try {
    const r = await postLead('conc-saturated-1', lead({ email: 's@example.com',
      phone: '+14158677777', address: '7 Sat St' }), '10.0.7.1');
    assert.strictEqual(r.status, 503);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    const dup = await postLead('conc-same-key-1', lead(), '10.0.7.1');
    assert.strictEqual(dup.status, 200);
  } finally { cfg.maxQueuedNotifications = saved; }
});

test('concurrency cap sheds load with 503 instead of piling up', async () => {
  const saved = cfg.maxConcurrentRequests;
  cfg.maxConcurrentRequests = 1; senderMode = 'slow';
  try {
    // Raw sockets: fetch connection pooling can serialize the requests and
    // hide the overlap this test exists to create.
    const http = require('http');
    const agent = new http.Agent({ maxSockets: 10 });
    const rawFlush = () => new Promise((resolve, reject) => {
      const r = http.request(base + '/api/outbox/flush', { method: 'POST', agent,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminToken,
          'X-Forwarded-For': '10.0.8.1' } },
        res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
      r.on('error', reject); r.end('{}');
    });
    const rs = await Promise.all([rawFlush(), rawFlush(), rawFlush()]);
    assert.ok(rs.some(r => r.status === 503), rs.map(r => r.status).join(','));
    assert.ok(rs.every(r => r.status === 200 || r.status === 503));
  } finally { cfg.maxConcurrentRequests = saved; senderMode = 'ok'; }
});
