const assert = require('assert');
const { Engine, classify, priceJob, pickTechnician, CATALOG } = require('./engine.js');
let pass = 0;
function test(name, fn) { try { fn(); pass++; console.log('ok -', name); }
  catch (e) { console.error('FAIL -', name, '\n ', e.message); process.exitCode = 1; } }
const lead = (o) => Object.assign({ customer: 'Jane Smith', email: 'jane@example.com',
  phone: '+1 415 867 2233', address: '12 Oak Street', zone: 'north', service: 'plumbing',
  description: 'Kitchen sink leak under the cabinet, water pooling', preferredWindow: 'Tomorrow 9-11 AM' }, o || {});

test('valid lead creates scheduled job with technician and estimate', () => {
  const e = new Engine(); const r = e.submitLead(lead(), 'lead-2026-0001');
  assert.strictEqual(r.statusCode, 202); assert.strictEqual(r.job.status, 'SCHEDULED');
  assert.ok(r.job.technician); assert.ok(r.job.estimate.total > 0);
  assert.strictEqual(e.notifyQueue.length, 1);
});
test('same key + same payload returns same job, no duplicate', () => {
  const e = new Engine(); const a = e.submitLead(lead(), 'lead-2026-0002');
  const b = e.submitLead(lead(), 'lead-2026-0002');
  assert.strictEqual(b.duplicate, true); assert.strictEqual(a.job.id, b.job.id);
  assert.strictEqual(e.jobs.length, 1);
});
test('same key + different payload is 409 conflict', () => {
  const e = new Engine(); e.submitLead(lead(), 'lead-2026-0003');
  assert.throws(() => e.submitLead(lead({ description: 'Different job entirely here' }), 'lead-2026-0003'),
    (err) => err.code === 409);
});
test('natural dedupe: same phone/address/service open job blocks duplicate', () => {
  const e = new Engine(); e.submitLead(lead(), 'lead-2026-0004');
  const b = e.submitLead(lead({ customer: 'Jane S' }), 'lead-2026-9999');
  assert.strictEqual(b.duplicate, true); assert.strictEqual(e.jobs.length, 1);
});
test('validation rejects bad email, phone, missing address, unknown service', () => {
  const e = new Engine();
  assert.throws(() => e.submitLead(lead({ email: 'nope' }), 'lead-2026-0005'), (x) => x.code === 422);
  assert.throws(() => e.submitLead(lead({ phone: '123' }), 'lead-2026-0005'), (x) => x.code === 422);
  assert.throws(() => e.submitLead(lead({ address: '' }), 'lead-2026-0005'), (x) => x.code === 422);
  assert.throws(() => e.submitLead(lead({ service: 'roofing' }), 'lead-2026-0005'), (x) => x.code === 422);
  assert.throws(() => e.submitLead(lead(), 'short'), (x) => x.code === 422);
});
test('classifier detects emergency, service from text, SLA', () => {
  const c = classify({ description: 'Burst pipe flooding the basement emergency' });
  assert.strictEqual(c.service, 'plumbing'); assert.strictEqual(c.urgency, 'emergency');
  assert.strictEqual(c.slaHours, 2);
  assert.strictEqual(classify({ description: 'AC not working, house hot' }).service, 'hvac');
});
test('technician pick prefers skill, same zone, least loaded', () => {
  const techs = [
    { id: 'a', name: 'A', skills: ['plumbing'], zone: 'south', activeJobs: 0, rating: 5 },
    { id: 'b', name: 'B', skills: ['plumbing'], zone: 'north', activeJobs: 2, rating: 4 },
    { id: 'c', name: 'C', skills: ['hvac'], zone: 'north', activeJobs: 0, rating: 5 }];
  assert.strictEqual(pickTechnician(techs, 'plumbing', 'north').id, 'b');
  assert.strictEqual(pickTechnician(techs, 'cleaning', 'north'), null);
});
test('server-side pricing from catalog, client total ignored', () => {
  const t = priceJob('plumbing', 2, [{ name: 'Valve', qty: 1, unitPrice: 25 }], 10, 0.05);
  assert.strictEqual(t.callout, CATALOG.plumbing.callout);
  assert.strictEqual(t.labor, 190); assert.strictEqual(t.parts, 25);
  assert.ok(Math.abs(t.total - (t.subtotal - t.discount + t.tax)) < 0.01);
});
test('state machine rejects invalid transitions', () => {
  const e = new Engine(); const { job } = e.submitLead(lead(), 'lead-2026-0006');
  assert.throws(() => e.advance(job.id, 'COMPLETED'), (x) => x.code === 409);
  assert.throws(() => e.advance(job.id, 'PAID'), (x) => x.code === 409);
  e.advance(job.id, 'DISPATCHED'); e.advance(job.id, 'IN_PROGRESS'); e.advance(job.id, 'COMPLETED');
  assert.strictEqual(job.status, 'COMPLETED');
});
test('invoice blocked before completion', () => {
  const e = new Engine(); const { job } = e.submitLead(lead(), 'lead-2026-0007');
  assert.throws(() => e.completeAndInvoice(job.id, { laborHours: 1 }), (x) => x.code === 409);
});
function completedJob(e, key, o) {
  const { job } = e.submitLead(lead(o), key);
  e.advance(job.id, 'DISPATCHED'); e.advance(job.id, 'IN_PROGRESS'); e.advance(job.id, 'COMPLETED');
  return job;
}
test('completed job invoices, payment triggers review request', () => {
  const e = new Engine(); const job = completedJob(e, 'lead-2026-0008');
  const r = e.completeAndInvoice(job.id, { laborHours: 1.5, parts: [{ name: 'Trap kit', qty: 1, unitPrice: 30 }] });
  assert.strictEqual(job.status, 'INVOICED'); assert.ok(r.invoice.number.startsWith('INV-'));
  e.markPaid(job.id); assert.strictEqual(job.status, 'PAID');
  assert.ok(e.notifyQueue.some(n => n.kind === 'review-request'));
});
test('completion retry is idempotent, no second invoice', () => {
  const e = new Engine(); const job = completedJob(e, 'lead-2026-0009');
  const a = e.completeAndInvoice(job.id, { laborHours: 1 });
  const b = e.completeAndInvoice(job.id, { laborHours: 9 });
  assert.strictEqual(b.duplicate, true); assert.strictEqual(a.invoice.number, b.invoice.number);
  assert.strictEqual(e.invoices.length, 1);
});
test('high value invoice waits for human approval', () => {
  const e = new Engine(); const job = completedJob(e, 'lead-2026-0010', { service: 'hvac', zone: 'central',
    description: 'Replace compressor and recharge system fully' });
  const r = e.completeAndInvoice(job.id, { laborHours: 4, parts: [{ name: 'Compressor', qty: 1, unitPrice: 650 }] });
  assert.strictEqual(r.needsApproval, true); assert.strictEqual(r.invoice.status, 'PENDING_APPROVAL');
  assert.ok(!e.notifyQueue.some(n => n.kind === 'invoice'));
  e.approveInvoice(job.id);
  assert.ok(e.notifyQueue.some(n => n.kind === 'invoice'));
});
test('big discount also needs approval, invalid discount rejected', () => {
  const e = new Engine(); const job = completedJob(e, 'lead-2026-0011');
  assert.throws(() => e.completeAndInvoice(job.id, { discountPct: 80 }), (x) => x.code === 422);
  const r = e.completeAndInvoice(job.id, { laborHours: 1, discountPct: 20 });
  assert.strictEqual(r.needsApproval, true);
});
test('notifications batch in groups of 5', () => {
  const e = new Engine();
  for (let i = 0; i < 6; i++) e.submitLead(lead({ phone: '+1 415 867 330' + i, address: i + ' Pine St',
    email: 'c' + i + '@example.com' }), 'lead-batch-00' + i);
  assert.strictEqual(e.notifyQueue.length, 6);
  const out = e.flushNotifications('test');
  assert.strictEqual(out.length, 6); assert.strictEqual(e.stats.batches, 2);
  assert.ok(out.every(x => x.delivered));
});
test('flaky provider retries with backoff then succeeds', () => {
  let calls = 0;
  const e = new Engine({ sender: () => ++calls >= 3 });
  e.submitLead(lead(), 'lead-2026-0012');
  const out = e.flushNotifications('test');
  assert.strictEqual(out[0].delivered, true);
  assert.strictEqual(out[0].notification.attempts.length, 3);
  assert.ok(out[0].notification.attempts[1].retryInMs > out[0].notification.attempts[0].retryInMs - 250);
});
test('down provider parks in DLQ, replay delivers after recovery', () => {
  let down = true;
  const e = new Engine({ sender: () => !down });
  e.submitLead(lead(), 'lead-2026-0013');
  e.flushNotifications('test');
  assert.strictEqual(e.dlq.length, 1);
  down = false;
  const out = e.replayDlq();
  assert.strictEqual(out[0].delivered, true); assert.strictEqual(e.dlq.length, 0);
});
test('one bad notification does not block the batch', () => {
  const e = new Engine({ sender: (n) => !n.to.includes('bad') });
  e.submitLead(lead({ email: 'bad@example.com' }), 'lead-2026-0014');
  e.submitLead(lead({ email: 'good@example.com', phone: '+1 555 999 8888', address: '9 Elm St' }), 'lead-2026-0015');
  const out = e.flushNotifications('test');
  assert.strictEqual(out.filter(x => x.delivered).length, 1);
  assert.strictEqual(e.dlq.length, 1);
});
test('cancel frees technician capacity', () => {
  const e = new Engine(); const { job } = e.submitLead(lead(), 'lead-2026-0016');
  const before = e.techs.find(t => t.id === job.technician.id).activeJobs;
  e.advance(job.id, 'CANCELLED');
  assert.strictEqual(e.techs.find(t => t.id === job.technician.id).activeJobs, before - 1);
});
test('audit log records the whole journey', () => {
  const e = new Engine(); const job = completedJob(e, 'lead-2026-0017');
  e.completeAndInvoice(job.id, { laborHours: 1 }); e.markPaid(job.id);
  const types = e.events.map(x => x.type);
  ['lead', 'state', 'queued'].forEach(t => assert.ok(types.includes(t), t));
});
console.log('\n' + pass + '/20 tests passed');
if (pass !== 20) process.exitCode = 1;
