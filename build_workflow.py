import json, uuid

def node(name, ntype, version, pos, params=None, **extra):
    n = {"parameters": params or {}, "id": str(uuid.uuid4()), "name": name,
         "type": ntype, "typeVersion": version, "position": pos}
    n.update(extra); return n
def code(js): return {"jsCode": js}

VALIDATE = r"""
// 1) Validate lead. Reject bad data early with 422. Never trust client prices.
// Mirrors engine.js validateLead: strict types, fake phone patterns
// (1111111111, 1234567890, 1212121212), local numbers with no country code,
// digit-only names, addresses with no house number, one-word descriptions.
// 'constructor'/'__proto__' cannot pass as a service via Object.prototype.
const raw = $input.first().json;
const body = (raw && typeof raw.body === 'object' && raw.body) ? raw.body : raw;
const headers = (raw && raw.headers) || {};
const key = headers['idempotency-key'] || (body && body.idempotencyKey) || '';
const CATALOG = { plumbing:{callout:79,hourly:95}, hvac:{callout:89,hourly:110},
  electrical:{callout:85,hourly:105}, cleaning:{callout:49,hourly:45}, handyman:{callout:59,hourly:65} };
const errors = [];
if (!body || typeof body !== 'object' || Array.isArray(body)) errors.push('lead must be an object');
const lead = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
if (typeof key !== 'string' || key.trim().length < 8 || key.length > 128)
  errors.push('Idempotency-Key required (8-128 chars)');
const reqStr = (f, max) => { if (typeof lead[f] !== 'string' || !lead[f].trim() || lead[f].length > max)
  errors.push(f + ' required (string, max ' + max + ' chars)'); };
reqStr('customer', 200); reqStr('address', 500); reqStr('description', 2000);
if (typeof lead.customer === 'string' && lead.customer.trim()) {
  const name = lead.customer.trim();
  if (/[\u0000-\u001f\u007f]/.test(lead.customer))
    errors.push('customer must be a single line without control characters');
  else if (name.length < 2 || !/\p{L}/u.test(name) || /\d/.test(name) ||
           /^(.)\1+$/.test(name.replace(/\s/g, '')))
    errors.push('Enter your real full name (letters only).');
}
if (typeof lead.address === 'string' && lead.address.trim()) {
  const address = lead.address.trim();
  if (address.length < 8 || !/\d/.test(address) || !/\p{L}/u.test(address) ||
      /^(.)\1+$/.test(address.replace(/\s/g, '')))
    errors.push('Enter a full service address with house number and street name.');
}
if (typeof lead.description === 'string' && lead.description.trim()) {
  const description = lead.description.trim();
  if (description.length < 10 || description.split(/\s+/).length < 2 ||
      !/\p{L}/u.test(description) || /^(.)\1+$/.test(description.replace(/\s/g, '')))
    errors.push('Describe the problem in at least 10 characters.');
}
const email = typeof lead.email === 'string' ? lead.email.trim() : '';
if (email.length > 254 || email.split('@')[0].length > 64 ||
    !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/.test(email))
  errors.push('Enter a valid email address.');
const isFakeDigits = digits => {
  if (/^(\d)\1+$/.test(digits) || new Set(digits).size <= 2) return true;
  for (let period = 1; period <= 3; period++) {
    let repeated = true;
    for (let i = period; i < digits.length; i++)
      if (digits[i] !== digits[i - period]) { repeated = false; break; }
    if (repeated) return true;
  }
  const core = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
  let asc = true, desc = true;
  for (let j = 1; j < core.length; j++) {
    const diff = Number(core[j]) - Number(core[j - 1]);
    if (diff !== 1 && !(core[j - 1] === '9' && core[j] === '0')) asc = false;
    if (diff !== -1 && !(core[j - 1] === '0' && core[j] === '9')) desc = false;
  }
  return asc || desc;
};
const phone = typeof lead.phone === 'string'
  ? lead.phone.trim().replace(/(?:ext\.?|x)\s*\d{1,6}$/i, '').trim() : '';
const digits = phone.replace(/\D/g, '');
const international = phone[0] === '+';
let nanp = null, phoneOk = /^\+?[\d\s().-]+$/.test(phone) &&
  digits.length >= 10 && digits.length <= 15 && !isFakeDigits(digits) &&
  !(international && digits[0] === '0');
if (phoneOk && international && digits[0] === '1') {
  if (digits.length !== 11) phoneOk = false; else nanp = digits.slice(1);
} else if (phoneOk && !international) {
  if (digits.length === 10) nanp = digits;
  else if (digits.length === 11 && digits[0] === '1') nanp = digits.slice(1);
  else phoneOk = false;
}
if (nanp && (!/^[2-9]/.test(nanp) || !/^[2-9]/.test(nanp.slice(3)) || nanp.slice(1, 3) === '11'))
  phoneOk = false;
if (!phoneOk)
  errors.push('Enter a real phone number with country code, for example +1 415 867 2233.');
const service = typeof lead.service === 'string' ? lead.service.trim().toLowerCase() : '';
if (lead.service != null && typeof lead.service !== 'string') errors.push('service must be a string');
else if (service && !Object.prototype.hasOwnProperty.call(CATALOG, service)) errors.push('unknown service');
if (lead.zone != null && typeof lead.zone !== 'string') errors.push('zone must be a string');
else if (typeof lead.zone === 'string' && lead.zone.trim() &&
         !['central','north','south'].includes(lead.zone.trim().toLowerCase()))
  errors.push('zone must be central, north or south.');
if (lead.preferredWindow != null && typeof lead.preferredWindow !== 'string')
  errors.push('preferredWindow must be a string');
const clean = { ...lead, service: service || undefined,
  zone: typeof lead.zone === 'string' ? lead.zone.trim().toLowerCase() || 'central' : 'central' };
return [{ json: { valid: errors.length === 0, errors, idempotencyKey: key, lead: clean } }];
"""

CLASSIFY = r"""
// 2) Classify service + urgency + lead score + SLA.
// Production: an LLM node fills this slot; this deterministic code stays
// as validator/fallback so a bad model output can never break dispatch.
const { lead, idempotencyKey } = $input.first().json;
const text = ((lead.service || '') + ' ' + (lead.description || '')).toLowerCase();
let service = typeof lead.service === 'string' ? lead.service.trim().toLowerCase() : '';
if (!['plumbing','hvac','electrical','cleaning','handyman'].includes(service)) service = '';
if (!service) {
  if (/plumb|pipe|drain|leak|toilet/.test(text)) service = 'plumbing';
  else if (/hvac|air condition|furnace|heat|cooling/.test(text)) service = 'hvac';
  else if (/electric|power|wiring|breaker|spark/.test(text)) service = 'electrical';
  else if (/clean/.test(text)) service = 'cleaning';
  else service = 'handyman';
}
const emergency = ['burst','flooding','gas leak','no heat','no power','sparking','sewage','emergency']
  .some(w => text.includes(w));
const high = ['leak','not working','broken','blocked','urgent','today'].some(w => text.includes(w));
const urgency = emergency ? 'emergency' : high ? 'high' : 'normal';
const score = Math.min(100, 40 + (emergency ? 35 : high ? 20 : 0) + (lead.address ? 10 : 0) + (lead.preferredWindow ? 10 : 0));
const slaHours = emergency ? 2 : high ? 8 : 24;
return [{ json: { lead, idempotencyKey, service, urgency, score, slaHours } }];
"""

DEDUPE_ASSIGN = r"""
// 3) Idempotency + natural dedupe + technician assignment.
// Same key+payload -> existing job. Same key, other payload -> 409.
// Same phone+address+service already open -> existing job (resent form).
// Demo store = workflow static data. Production: Postgres, UNIQUE
// idempotency_key, queue claimed with SELECT ... FOR UPDATE SKIP LOCKED.
const store = $getWorkflowStaticData('global');
store.jobs = store.jobs || {}; store.openIndex = store.openIndex || {}; store.queue = store.queue || [];
const { lead, idempotencyKey, service, urgency, score, slaHours } = $input.first().json;
function hash(s){let h=0x811c9dc5;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return ('0000000'+h.toString(16)).slice(-8);}
const normText = v => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();
const normAddr = v => normText(v).replace(/[.,#]/g, '').replace(/\s+/g, ' ').trim();
const canonical = JSON.stringify({ customer:normText(lead.customer),
  email:String(lead.email).trim().toLowerCase(), phone:String(lead.phone).replace(/[^\d+]/g,''),
  address:normAddr(lead.address), service, description:normText(lead.description),
  zone:normText(lead.zone) || 'central', preferredWindow:normText(lead.preferredWindow) });
const payloadHash = hash(canonical);
// Prefix every store key: a raw key of '__proto__' or 'constructor' would
// otherwise collide with Object.prototype instead of being a plain record.
const storeKey = 'k:' + idempotencyKey;
const existing = store.jobs[storeKey];
if (existing && existing.payloadHash !== payloadHash)
  return [{ json: { conflict:true, duplicate:false, statusCode:409, error:'Idempotency-Key reused with different payload' } }];
if (existing) return [{ json: { conflict:false, duplicate:true, statusCode:200, job: existing.job } }];
const openKey = [String(lead.phone).replace(/[^\d+]/g,''), normAddr(lead.address), service].join('|');
if (store.openIndex[openKey]) {
  const job = store.jobs[store.openIndex[openKey]].job;
  store.jobs[storeKey] = { payloadHash, job };
  return [{ json: { conflict:false, duplicate:true, statusCode:200, job } }];
}
// Backpressure: a saturated notification queue refuses NEW leads with 503
// (duplicates above still return) instead of growing static data forever.
if (store.queue.length >= 500)
  return [{ json: { conflict:false, duplicate:false, statusCode:503,
    error:'Notification queue saturated. Retry later.' } }];
// Assign: skill match, same zone first, least loaded, then rating.
const TECHS = [
  {id:'tech-ali',name:'Ali Raza',skills:['plumbing','handyman'],zone:'north',activeJobs:1,rating:4.9},
  {id:'tech-sara',name:'Sara Khan',skills:['hvac','electrical'],zone:'central',activeJobs:0,rating:4.8},
  {id:'tech-omar',name:'Omar Farooq',skills:['electrical','handyman'],zone:'south',activeJobs:2,rating:4.7},
  {id:'tech-mia',name:'Mia Chen',skills:['cleaning','handyman'],zone:'central',activeJobs:0,rating:5.0},
  {id:'tech-john',name:'John Miller',skills:['plumbing','hvac'],zone:'north',activeJobs:3,rating:4.6}];
const zone = lead.zone || 'central';
const tech = TECHS.filter(t => t.skills.includes(service)).sort((a,b) =>
  ((a.zone===zone?0:1)-(b.zone===zone?0:1)) || (a.activeJobs-b.activeJobs) || (b.rating-a.rating))[0] || null;
const CATALOG = { plumbing:{callout:79,hourly:95}, hvac:{callout:89,hourly:110},
  electrical:{callout:85,hourly:105}, cleaning:{callout:49,hourly:45}, handyman:{callout:59,hourly:65} };
const c = CATALOG[service];
const estimate = Math.round((c.callout + c.hourly) * 1.05 * 100) / 100;
const job = { id:'JOB-' + hash(idempotencyKey).toUpperCase(), idempotencyKey,
  customer:lead.customer, email:lead.email, phone:lead.phone, address:lead.address, zone,
  service, urgency, score, slaHours, preferredWindow: lead.preferredWindow || 'Next available',
  technician: tech ? {id:tech.id,name:tech.name} : null, estimate, status:'SCHEDULED',
  history:['NEW','QUALIFIED','SCHEDULED'], createdAt:new Date().toISOString() };
store.jobs[storeKey] = { payloadHash, job };
store.openIndex[openKey] = storeKey;
store.queue.push({ kind:'confirmation', jobId:job.id, to:job.email,
  text:`Hi ${job.customer}, your ${service} job ${job.id} is scheduled (${job.preferredWindow}). Technician: ${tech?tech.name:'to be confirmed'}.` });
return [{ json: { conflict:false, duplicate:false, statusCode:202, job } }];
"""

COMPLETE = r"""
// 4) Completion webhook: invoice ONLY on an explicit COMPLETED status,
// totals recomputed server-side from catalog. Retry-safe: existing invoice
// is returned. Total >= $500 or discount > 15% -> human approval.
// Invalid numbers (NaN/Infinity/negative/huge) are 422, never a NaN total
// that slips past the approval gate. Enable Header Auth on this webhook in
// n8n before exposing it: anyone who can call it can invoice a job.
const store = $getWorkflowStaticData('global');
store.jobs = store.jobs || {}; store.queue = store.queue || [];
const raw = $input.first().json;
const body = (raw && typeof raw.body === 'object' && raw.body) ? raw.body : raw;
if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.jobId !== 'string')
  return [{ json: { error:'jobId required', statusCode:422 } }];
const rec = Object.values(store.jobs).find(r => r && r.job && r.job.id === body.jobId);
if (!rec) return [{ json: { error:'job not found', statusCode:404 } }];
const job = rec.job;
if (job.invoice) return [{ json: { duplicate:true, job, invoice: job.invoice } }];
if (body.status !== 'COMPLETED')
  return [{ json: { error:'invoice blocked until job COMPLETED', statusCode:409 } }];
const laborHours = body.laborHours != null ? Number(body.laborHours) : 1;
const discountPct = body.discountPct != null ? Number(body.discountPct) : 0;
if (!Number.isFinite(laborHours) || laborHours < 0 || laborHours > 100)
  return [{ json: { error:'laborHours must be 0-100', statusCode:422 } }];
if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 50)
  return [{ json: { error:'discountPct must be 0-50', statusCode:422 } }];
if (body.parts != null && !Array.isArray(body.parts))
  return [{ json: { error:'parts must be an array', statusCode:422 } }];
const partsIn = body.parts || [];
if (partsIn.length > 100) return [{ json: { error:'parts limited to 100 items', statusCode:422 } }];
for (let i = 0; i < partsIn.length; i++) {
  const part = partsIn[i];
  if (!part || typeof part !== 'object' || typeof part.name !== 'string' || !part.name.trim()
      || !Number.isFinite(Number(part.qty)) || Number(part.qty) <= 0 || Number(part.qty) > 10000
      || !Number.isFinite(Number(part.unitPrice)) || Number(part.unitPrice) < 0 || Number(part.unitPrice) > 1e6)
    return [{ json: { error:'parts[' + i + '] is invalid', statusCode:422 } }];
}
const CATALOG = { plumbing:{callout:79,hourly:95}, hvac:{callout:89,hourly:110},
  electrical:{callout:85,hourly:105}, cleaning:{callout:49,hourly:45}, handyman:{callout:59,hourly:65} };
if (!Object.prototype.hasOwnProperty.call(CATALOG, job.service))
  return [{ json: { error:'unknown service on job', statusCode:422 } }];
const c = CATALOG[job.service];
const r2 = n => Math.round(n*100)/100;
const labor = r2(laborHours * c.hourly);
const parts = r2(partsIn.reduce((sum,p) => sum + Number(p.qty) * Number(p.unitPrice), 0));
const subtotal = r2(c.callout + labor + parts);
const discount = r2(subtotal * discountPct / 100);
const tax = r2((subtotal - discount) * 0.05);
const total = r2(subtotal - discount + tax);
if (!Number.isFinite(total) || total < 0)
  return [{ json: { error:'invoice total is not a valid amount', statusCode:422 } }];
function hash(s){let h=0x811c9dc5;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return ('0000000'+h.toString(16)).slice(-8);}
const needsApproval = total >= 500 || discountPct > 15;
job.invoice = { number:'INV-' + hash(job.idempotencyKey).toUpperCase(), jobId:job.id,
  totals:{callout:c.callout,labor,parts,subtotal,discount,tax,total},
  status: needsApproval ? 'PENDING_APPROVAL' : 'SENT' };
job.status = 'INVOICED';
if (!needsApproval) store.queue.push({ kind:'invoice', jobId:job.id, to:job.email,
  text:`Invoice ${job.invoice.number} for ${job.id}: $${total.toFixed(2)}` });
return [{ json: { duplicate:false, needsApproval, job, invoice: job.invoice } }];
"""

FLUSH = r"""
// 5) Batching: flush notifications in batches of 5. Schedule trigger calls
// this every minute so partial batches never wait. Per-item delivery below
// means one bad address never blocks the batch.
const store = $getWorkflowStaticData('global');
store.queue = store.queue || [];
const batch = store.queue.splice(0, 5);
if (!batch.length) return [{ json: { empty:true, message:'No notifications queued' } }];
return batch.map(n => ({ json: n }));
"""

DLQ = r"""
// 6) Dead letter queue: park failed notification with error + time.
// Nothing is silently lost. Replay after the provider recovers.
const store = $getWorkflowStaticData('global');
store.dlq = store.dlq || [];
const item = $input.first().json;
store.dlq.push({ ...item, failedAt: new Date().toISOString() });
return [{ json: { parkedInDlq:true, dlqSize: store.dlq.length, item } }];
"""

nodes = [
  node("Lead Webhook", "n8n-nodes-base.webhook", 2, [0,0],
       {"httpMethod":"POST","path":"home-services-lead","responseMode":"responseNode","options":{}}),
  node("Validate Lead", "n8n-nodes-base.code", 2, [220,0], code(VALIDATE)),
  node("Valid?", "n8n-nodes-base.if", 2, [440,0],
       {"conditions":{"options":{"caseSensitive":True},"conditions":[
         {"leftValue":"={{ $json.valid }}","rightValue":True,"operator":{"type":"boolean","operation":"true"}}]}}),
  node("Reject 422", "n8n-nodes-base.respondToWebhook", 1, [440,220],
       {"respondWith":"json","responseBody":"={{ JSON.stringify({error:$json.errors}) }}","options":{"responseCode":422}}),
  node("Classify Urgency Score SLA", "n8n-nodes-base.code", 2, [660,0], code(CLASSIFY)),
  node("Dedupe Assign Schedule", "n8n-nodes-base.code", 2, [880,0], code(DEDUPE_ASSIGN)),
  node("Conflict?", "n8n-nodes-base.if", 2, [1100,0],
       {"conditions":{"options":{"caseSensitive":True},"conditions":[
         {"leftValue":"={{ $json.conflict }}","rightValue":True,"operator":{"type":"boolean","operation":"true"}}]}}),
  node("Respond 409", "n8n-nodes-base.respondToWebhook", 1, [1100,220],
       {"respondWith":"json","responseBody":"={{ JSON.stringify({error:$json.error}) }}","options":{"responseCode":409}}),
  node("Respond Job", "n8n-nodes-base.respondToWebhook", 1, [1320,0],
       {"respondWith":"json","responseBody":"={{ JSON.stringify({duplicate:$json.duplicate,job:$json.job,error:$json.error}) }}","options":{"responseCode":"={{ $json.statusCode || 200 }}"}}),
  node("Completion Webhook", "n8n-nodes-base.webhook", 2, [0,420],
       {"httpMethod":"POST","path":"home-services-complete","responseMode":"responseNode","options":{}}),
  node("Complete And Invoice", "n8n-nodes-base.code", 2, [220,420], code(COMPLETE)),
  node("Needs Approval?", "n8n-nodes-base.if", 2, [440,420],
       {"conditions":{"options":{"caseSensitive":True},"conditions":[
         {"leftValue":"={{ $json.needsApproval }}","rightValue":True,"operator":{"type":"boolean","operation":"true"}}]}}),
  node("Human Approval Gate", "n8n-nodes-base.code", 2, [660,560], code(
       "// High-value invoice held here. Manager approves in dashboard/CRM,\n"
       "// then approval webhook queues the invoice notification.\n"
       "return [{ json: { heldForApproval:true, invoice:$input.first().json.invoice } }];")),
  node("Respond Invoice", "n8n-nodes-base.respondToWebhook", 1, [660,420],
       {"respondWith":"json","responseBody":"={{ JSON.stringify({invoice:$json.invoice,needsApproval:$json.needsApproval,error:$json.error}) }}","options":{"responseCode":"={{ $json.statusCode || 200 }}"}}),
  node("Schedule Trigger 1m", "n8n-nodes-base.scheduleTrigger", 1.2, [0,760],
       {"rule":{"interval":[{"field":"minutes","minutesInterval":1}]}}),
  node("Flush Notification Batch", "n8n-nodes-base.code", 2, [220,760], code(FLUSH)),
  node("Deliver Notification", "n8n-nodes-base.code", 2, [440,760], code(
       "// Simulated provider. Production: replace with HTTP Request / email /\n"
       "// SMS node, KEEP retry settings (3 tries, backoff) on that node.\n"
       "const n = $input.first().json;\n"
       "if (n.empty) return [{ json: n }];\n"
       "return [{ json: { ...n, delivered:true, deliveredAt:new Date().toISOString() } }];"),
       retryOnFail=True, maxTries=3, waitBetweenTries=2000, onError="continueErrorOutput"),
  node("Dead Letter Queue", "n8n-nodes-base.code", 2, [660,900], code(DLQ)),
  node("Audit Log", "n8n-nodes-base.code", 2, [660,760], code(
       "// Every delivery outcome is auditable. Production: insert into\n"
       "// Postgres audit table / append to CRM timeline.\n"
       "const n = $input.first().json;\n"
       "return [{ json: { audited:true, kind:n.kind, jobId:n.jobId, delivered:!!n.delivered } }];")),
]

connections = {}
def add(src, dst, out=0):
    c = connections.setdefault(src, {"main": [[], []]})
    while len(c["main"]) <= out: c["main"].append([])
    c["main"][out].append({"node": dst, "type": "main", "index": 0})

add("Lead Webhook", "Validate Lead"); add("Validate Lead", "Valid?")
add("Valid?", "Classify Urgency Score SLA", 0); add("Valid?", "Reject 422", 1)
add("Classify Urgency Score SLA", "Dedupe Assign Schedule")
add("Dedupe Assign Schedule", "Conflict?")
add("Conflict?", "Respond 409", 0); add("Conflict?", "Respond Job", 1)
add("Completion Webhook", "Complete And Invoice")
add("Complete And Invoice", "Needs Approval?")
add("Needs Approval?", "Human Approval Gate", 0); add("Needs Approval?", "Respond Invoice", 1)
add("Human Approval Gate", "Respond Invoice")
add("Schedule Trigger 1m", "Flush Notification Batch")
add("Flush Notification Batch", "Deliver Notification")
add("Deliver Notification", "Audit Log", 0); add("Deliver Notification", "Dead Letter Queue", 1)

wf = {"name": "Home Services Lead to Job to Invoice", "nodes": nodes,
      "connections": connections, "settings": {"executionOrder": "v1"},
      "pinData": {}, "meta": {"templateCredsSetupCompleted": True}}
with open("n8n-workflow.json", "w") as f:
    json.dump(wf, f, indent=2)
print(f"workflow: {len(nodes)} nodes")
