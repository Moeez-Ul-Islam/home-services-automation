'use strict';
/* Round-2 invalid-data grill (2026-12-15): prototype-key services, advance
   bypassing invoice/payment, null bodies, NaN/Infinity money, address
   dedupe variants, and the mirrored n8n code nodes. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Engine, validateLead, classify, priceJob } = require('../engine.js');
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { Service } = require('../server/service');
const { createApp } = require('../server/app');
const lead = o => Object.assign({ customer: 'Jane', email: 'jane@example.com', phone: '+14158672233',
  address: '12 Oak St', zone: 'north', service: 'plumbing', description: 'Kitchen sink is leaking' }, o || {});

test('prototype keys are not services; case/space variants normalize', () => {
  for (const svc of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])
    assert.ok(validateLead(lead({ service: svc }), 'key-12345678').length, svc);
  for (const svc of ['Plumbing', 'PLUMBING', ' plumbing ']) {
    assert.deepStrictEqual(validateLead(lead({ service: svc }), 'key-12345678'), [], svc);
    assert.strictEqual(classify(lead({ service: svc })).service, 'plumbing');
  }
  assert.throws(() => priceJob('constructor', 1, [], 0, 0.05), /unknown service/);
  assert.strictEqual(classify(null).service, 'handyman'); // never throws
});

test('engine rejects wrong types and junk instead of coercing', () => {
  const e = new Engine();
  for (const bad of [{ customer: { x: 1 } }, { zone: { x: 1 } }, { phone: '++++++++++' },
      { phone: 'call-me-now' }, { email: 'a'.repeat(290) + '@example.com' },
      { description: 'x'.repeat(2001) }, { customer: '   ' }])
    assert.throws(() => e.submitLead(lead(bad), 'key-bad-' + Math.random()), err => err.code === 422);
  assert.throws(() => e.submitLead(lead(), '        '), err => err.code === 422);
  assert.throws(() => e.submitLead(lead(), 'k'.repeat(129)), err => err.code === 422);
  // Legit phone with extension is accepted.
  assert.strictEqual(e.submitLead(lead({ phone: '+1 415 867 2233 ext 123' }), 'key-ext-1').duplicate, false);
});

test('address spacing/punctuation variants dedupe to the open job', () => {
  const e = new Engine();
  e.submitLead(lead(), 'key-addr-1');
  assert.strictEqual(e.submitLead(lead({ address: '12  Oak   St.' }), 'key-addr-2').duplicate, true);
  assert.strictEqual(e.jobs.length, 1);
});

test('advance cannot skip invoice or payment; approval gate holds in engine', () => {
  const e = new Engine();
  const j = e.submitLead(lead(), 'key-adv-1').job;
  for (const to of ['INVOICED', 'PAID', 'QUALIFIED', 'SCHEDULED', 'NEW'])
    assert.throws(() => e.advance(j.id, to), err => err.code === 409, String(to));
  for (const to of [{ x: 1 }, null, 'BOGUS'])
    assert.throws(() => e.advance(j.id, to), err => err.code === 422, String(to));
  e.advance(j.id, 'DISPATCHED'); e.advance(j.id, 'IN_PROGRESS'); e.advance(j.id, 'COMPLETED');
  assert.throws(() => e.advance(j.id, 'INVOICED'), err => err.code === 409);
  const r = e.completeAndInvoice(j.id, { laborHours: 2, parts: [{ name: 'Boiler', qty: 1, unitPrice: 900 }] });
  assert.strictEqual(r.needsApproval, true);
  assert.throws(() => e.markPaid(j.id), err => err.code === 409);
});

test('NaN/Infinity/negative money never becomes an invoice', () => {
  const e = new Engine();
  const j = e.submitLead(lead(), 'key-money-1').job;
  e.advance(j.id, 'DISPATCHED'); e.advance(j.id, 'IN_PROGRESS'); e.advance(j.id, 'COMPLETED');
  for (const work of [{ laborHours: Infinity }, { laborHours: NaN }, { laborHours: -5 },
      { discountPct: NaN }, { discountPct: 101 }, { parts: 'nope' }, { parts: [null] },
      { parts: [{ name: 'x', qty: Infinity, unitPrice: 0 }] },
      { parts: [{ name: 'x', qty: 1, unitPrice: -1 }] }, 'nope', [1, 2]])
    assert.throws(() => e.completeAndInvoice(j.id, work), err => err.code === 422, JSON.stringify(work));
  assert.strictEqual(j.invoice, null);
  assert.strictEqual(j.status, 'COMPLETED');
});

/* --- API layer --- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-invalid-'));
let server, base, db, cfg, adminToken;
async function req(method, p, { token, apiKey, idem, body, rawBody } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(apiKey ? { 'X-Api-Key': apiKey } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}) },
    body: rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body)) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
before(async () => {
  cfg = loadConfig({ NODE_ENV: 'test', DB_PATH: path.join(tmp, 'i.db'),
    SESSION_SECRET: 'test-secret-test-secret-test-secret', WEBHOOK_API_KEY: 'test-webhook-key-123456',
    ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'admin-password-123' });
  db = openDb(path.join(tmp, 'i.db'));
  server = createApp({ db, cfg, service: new Service(db, cfg, async () => true), log: () => {} });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  adminToken = (await req('POST', '/api/auth/login', { body: { email: cfg.adminEmail, password: cfg.adminPassword } })).json.token;
});
after(() => new Promise(r => server.close(() => { db.close(); r(); })));

test('API: prototype service 422, capitalized service accepted and normalized', async () => {
  for (const svc of ['constructor', '__proto__']) {
    const r = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'inv-' + svc, body: lead({ service: svc }) });
    assert.strictEqual(r.status, 422, svc);
  }
  const ok = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'inv-caps-1',
    body: lead({ service: ' Plumbing ', phone: '+14158673344', address: '4 Caps Ct' }) });
  assert.strictEqual(ok.status, 202);
  assert.strictEqual(ok.json.job.service, 'plumbing');
  assert.ok(Number.isFinite(ok.json.job.estimate.total));
});

test('API: null/array/string bodies are 422, never 500', async () => {
  for (const rawBody of ['null', '[]', '"x"', '42']) {
    assert.strictEqual((await req('POST', '/api/auth/login', { rawBody })).status, 422, rawBody);
    assert.strictEqual((await req('POST', '/api/users', { token: adminToken, rawBody })).status, 422, rawBody);
    assert.strictEqual((await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'inv-body-1', rawBody })).status, 422, rawBody);
  }
  const a = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'inv-adv-1',
    body: lead({ phone: '+14158675566', address: '8 Null Way' }) });
  const id = a.json.job.id;
  assert.strictEqual((await req('POST', '/api/jobs/' + id + '/advance', { token: adminToken, rawBody: 'null' })).status, 422);
  assert.strictEqual((await req('POST', '/api/jobs/' + id + '/complete-invoice', { token: adminToken, rawBody: '[]' })).status, 422);
});

test('API: advance cannot reach INVOICED/PAID without invoice and payment', async () => {
  const a = await req('POST', '/api/leads', { apiKey: cfg.webhookApiKey, idem: 'inv-adv-2',
    body: lead({ phone: '+14158677788', address: '9 Bypass Rd' }) });
  const id = a.json.job.id;
  for (const to of ['DISPATCHED', 'IN_PROGRESS', 'COMPLETED'])
    assert.strictEqual((await req('POST', '/api/jobs/' + id + '/advance', { token: adminToken, body: { to } })).status, 200);
  for (const to of ['INVOICED', 'PAID'])
    assert.strictEqual((await req('POST', '/api/jobs/' + id + '/advance', { token: adminToken, body: { to } })).status, 409, to);
  const job = (await req('GET', '/api/jobs/' + id, { token: adminToken })).json.job;
  assert.strictEqual(job.status, 'COMPLETED');
  assert.strictEqual(job.invoice, null);
});

test('API: user password length matches login limit', async () => {
  const r = await req('POST', '/api/users', { token: adminToken,
    body: { email: 'long@example.com', password: 'p'.repeat(200), role: 'viewer' } });
  assert.strictEqual(r.status, 422);
});

/* --- n8n code nodes, executed with stubs --- */
function runNode(name, inputJson, store) {
  const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'n8n-workflow.json'), 'utf8'));
  const node = wf.nodes.find(n => n.name === name);
  const $input = { first: () => ({ json: inputJson }) };
  const $getWorkflowStaticData = () => store;
  return new Function('$input', '$getWorkflowStaticData', node.parameters.jsCode)($input, $getWorkflowStaticData)[0].json;
}
test('n8n validate node rejects prototype service and object fields', () => {
  const bad = runNode('Validate Lead', { body: lead({ service: 'constructor' }), headers: { 'idempotency-key': 'n8n-key-1' } }, {});
  assert.strictEqual(bad.valid, false);
  const bad2 = runNode('Validate Lead', { body: lead({ customer: { x: 1 } }), headers: { 'idempotency-key': 'n8n-key-2' } }, {});
  assert.strictEqual(bad2.valid, false);
  const ok = runNode('Validate Lead', { body: lead({ service: 'Plumbing' }), headers: { 'idempotency-key': '__proto__' } }, {});
  assert.strictEqual(ok.valid, true);
  assert.strictEqual(ok.lead.service, 'plumbing');
});
test('n8n dedupe store survives __proto__ idempotency key', () => {
  const store = {};
  const input = { lead: lead(), idempotencyKey: '__proto__', service: 'plumbing', urgency: 'high', score: 70, slaHours: 8 };
  const first = runNode('Dedupe Assign Schedule', input, store);
  assert.strictEqual(first.duplicate, false);
  const again = runNode('Dedupe Assign Schedule', input, store);
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual({}.polluted, undefined);
});
test('n8n complete node requires explicit COMPLETED and sane money', () => {
  const store = { jobs: { 'k:key-1': { payloadHash: 'x', job: { id: 'JOB-1', idempotencyKey: 'key-1',
    service: 'plumbing', email: 'jane@example.com', status: 'SCHEDULED' } } }, queue: [] };
  assert.strictEqual(runNode('Complete And Invoice', { body: { jobId: 'JOB-1' } }, store).statusCode, 409);
  assert.strictEqual(runNode('Complete And Invoice',
    { body: { jobId: 'JOB-1', status: 'COMPLETED', parts: [{ name: 'x', qty: 1, unitPrice: -500 }] } }, store).statusCode, 422);
  assert.strictEqual(runNode('Complete And Invoice',
    { body: { jobId: 'JOB-1', status: 'COMPLETED', discountPct: 200 } }, store).statusCode, 422);
  assert.strictEqual(runNode('Complete And Invoice',
    { body: { jobId: 'JOB-1', status: 'COMPLETED', parts: 'nope' } }, store).statusCode, 422);
  const ok = runNode('Complete And Invoice',
    { body: { jobId: 'JOB-1', status: 'COMPLETED', laborHours: 1, parts: [] } }, store);
  assert.ok(Number.isFinite(ok.invoice.totals.total) && ok.invoice.totals.total > 0);
});

test('fake phones and junk fields are rejected; real international number passes', () => {
  const badPhones = ['1111111111', '9999999999', '1234567890', '0987654321',
    '1212121212', '1231231231', '1112221112', '03201234567', '12345',
    '+1 015 867 2233', '+1 415 067 2233', '+0 415 867 2233', '415-867-223',
    '+1 415 867 22334', 'call-me-now', '++++++++++'];
  for (const phone of badPhones)
    assert.ok(validateLead(lead({ phone }), 'key-phone-1').length, phone);
  for (const phone of ['+1 415 867 2233', '415 867 2233', '1 415 867 2233',
      '+92 320 6265234', '+44 20 7946 0958', '+1 415 867 2233 ext 123'])
    assert.deepStrictEqual(validateLead(lead({ phone }), 'key-phone-2'), [], phone);
  for (const bad of [{ customer: '12345' }, { customer: 'aaaa' }, { customer: 'A' },
      { customer: 'Jane2' }, { email: 'jane@example' }, { email: 'jane..doe@example.com' },
      { email: '@example.com' }, { email: 'jane@example.c' },
      { address: 'x' }, { address: 'Oak Street' }, { address: '12345678' },
      { description: 'leak' }, { description: 'aaaaaaaaaa' }, { description: '1234567890' },
      { zone: 'east' }])
    assert.ok(validateLead(lead(bad), 'key-junk-1').length, JSON.stringify(bad));
  const n8nBad = runNode('Validate Lead',
    { body: lead({ phone: '1111111111' }), headers: { 'idempotency-key': 'n8n-key-9' } }, {});
  assert.strictEqual(n8nBad.valid, false);
});
