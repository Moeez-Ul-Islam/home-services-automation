import json, uuid

def node(name, ntype, version, pos, params=None, **extra):
    n = {"parameters": params or {}, "id": str(uuid.uuid4()), "name": name,
         "type": ntype, "typeVersion": version, "position": pos}
    n.update(extra); return n
def code(js): return {"jsCode": js}

VALIDATE = r"""
// 1) Validate lead. Reject bad data early with 422. Never trust client prices.
const body = $input.first().json.body || $input.first().json;
const headers = $input.first().json.headers || {};
const key = headers['idempotency-key'] || body.idempotencyKey || '';
const CATALOG = { plumbing:{callout:79,hourly:95}, hvac:{callout:89,hourly:110},
  electrical:{callout:85,hourly:105}, cleaning:{callout:49,hourly:45}, handyman:{callout:59,hourly:65} };
const errors = [];
if (!key || key.length < 8) errors.push('Idempotency-Key required (min 8 chars)');
if (!body.customer) errors.push('customer required');
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email || '')) errors.push('valid email required');
if (String(body.phone || '').replace(/[^\d+]/g,'').length < 10) errors.push('valid phone required');
if (!body.address) errors.push('service address required');
if (!body.description) errors.push('description required');
if (body.service && !CATALOG[body.service]) errors.push('unknown service');
return [{ json: { valid: errors.length === 0, errors, idempotencyKey: key, lead: body } }];
"""

CLASSIFY = r"""
// 2) Classify service + urgency + lead score + SLA.
// Production: an LLM node fills this slot; this deterministic code stays
// as validator/fallback so a bad model output can never break dispatch.
const { lead, idempotencyKey } = $input.first().json;
const text = ((lead.service || '') + ' ' + (lead.description || '')).toLowerCase();
let service = lead.service;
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
const canonical = JSON.stringify({ customer:String(lead.customer).trim().toLowerCase(),
  email:String(lead.email).trim().toLowerCase(), phone:String(lead.phone).replace(/[^\d+]/g,''),
  address:String(lead.address).trim().toLowerCase(), service, description:String(lead.description).trim().toLowerCase() });
const payloadHash = hash(canonical);
const existing = store.jobs[idempotencyKey];
if (existing && existing.payloadHash !== payloadHash)
  return [{ json: { conflict:true, duplicate:false, statusCode:409, error:'Idempotency-Key reused with different payload' } }];
if (existing) return [{ json: { conflict:false, duplicate:true, statusCode:200, job: existing.job } }];
const openKey = [String(lead.phone).replace(/[^\d+]/g,''), String(lead.address).trim().toLowerCase(), service].join('|');
if (store.openIndex[openKey]) {
  const job = store.jobs[store.openIndex[openKey]].job;
  store.jobs[idempotencyKey] = { payloadHash, job };
  return [{ json: { conflict:false, duplicate:true, statusCode:200, job } }];
}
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
store.jobs[idempotencyKey] = { payloadHash, job };
store.openIndex[openKey] = idempotencyKey;
store.queue.push({ kind:'confirmation', jobId:job.id, to:job.email,
  text:`Hi ${job.customer}, your ${service} job ${job.id} is scheduled (${job.preferredWindow}). Technician: ${tech?tech.name:'to be confirmed'}.` });
return [{ json: { conflict:false, duplicate:false, statusCode:202, job } }];
"""

COMPLETE = r"""
// 4) Completion webhook: invoice ONLY after COMPLETED, totals recomputed
// server-side from catalog. Retry-safe: existing invoice is returned.
// Total >= $500 or discount > 15% -> human approval before sending.
const store = $getWorkflowStaticData('global');
store.jobs = store.jobs || {}; store.queue = store.queue || [];
const body = $input.first().json.body || $input.first().json;
const rec = Object.values(store.jobs).find(r => r.job.id === body.jobId);
if (!rec) return [{ json: { error:'job not found', statusCode:404 } }];
const job = rec.job;
if (job.invoice) return [{ json: { duplicate:true, job, invoice: job.invoice } }];
if (body.status && body.status !== 'COMPLETED')
  return [{ json: { error:'invoice blocked until job COMPLETED', statusCode:409 } }];
const CATALOG = { plumbing:{callout:79,hourly:95}, hvac:{callout:89,hourly:110},
  electrical:{callout:85,hourly:105}, cleaning:{callout:49,hourly:45}, handyman:{callout:59,hourly:65} };
const c = CATALOG[job.service];
const r2 = n => Math.round(n*100)/100;
const labor = r2((body.laborHours ?? 1) * c.hourly);
const parts = r2((body.parts || []).reduce((s,p) => s + p.qty * p.unitPrice, 0));
const subtotal = r2(c.callout + labor + parts);
const discount = r2(subtotal * (body.discountPct || 0) / 100);
const tax = r2((subtotal - discount) * 0.05);
const total = r2(subtotal - discount + tax);
function hash(s){let h=0x811c9dc5;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return ('0000000'+h.toString(16)).slice(-8);}
const needsApproval = total >= 500 || (body.discountPct || 0) > 15;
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
       {"respondWith":"json","responseBody":"={{ JSON.stringify({duplicate:$json.duplicate,job:$json.job}) }}","options":{}}),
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
       {"respondWith":"json","responseBody":"={{ JSON.stringify({invoice:$json.invoice,needsApproval:$json.needsApproval}) }}","options":{}}),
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
