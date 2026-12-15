/* Home Services Job-to-Invoice engine.
   Same logic runs in the browser dashboard, in Node tests, and mirrored
   inside the n8n Code nodes. Deterministic classifier = validator/fallback;
   in production an LLM fills the same classify slot and this code verifies. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HomeServicesEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CATALOG = {
    plumbing:   { label: 'Plumbing',   skill: 'plumbing',   callout: 79,  hourly: 95,  slaHours: 24 },
    hvac:       { label: 'HVAC',       skill: 'hvac',       callout: 89,  hourly: 110, slaHours: 24 },
    electrical: { label: 'Electrical', skill: 'electrical', callout: 85,  hourly: 105, slaHours: 24 },
    cleaning:   { label: 'Cleaning',   skill: 'cleaning',   callout: 49,  hourly: 45,  slaHours: 72 },
    handyman:   { label: 'Handyman',   skill: 'handyman',   callout: 59,  hourly: 65,  slaHours: 72 }
  };
  var EMERGENCY = ['burst', 'flooding', 'flood', 'gas leak', 'no heat', 'no power', 'sparking', 'sewage', 'emergency', 'leaking badly'];
  var HIGH = ['leak', 'not working', 'broken', 'blocked', 'no hot water', 'urgent', 'today'];
  var TRANSITIONS = {
    NEW: ['QUALIFIED', 'CANCELLED'],
    QUALIFIED: ['SCHEDULED', 'CANCELLED'],
    SCHEDULED: ['DISPATCHED', 'CANCELLED'],
    DISPATCHED: ['IN_PROGRESS', 'CANCELLED'],
    IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
    COMPLETED: ['INVOICED'],
    INVOICED: ['PAID'],
    PAID: [], CANCELLED: []
  };
  var DEFAULT_TECHS = [
    { id: 'tech-ali', name: 'Ali Raza', skills: ['plumbing', 'handyman'], zone: 'north', activeJobs: 1, rating: 4.9 },
    { id: 'tech-sara', name: 'Sara Khan', skills: ['hvac', 'electrical'], zone: 'central', activeJobs: 0, rating: 4.8 },
    { id: 'tech-omar', name: 'Omar Farooq', skills: ['electrical', 'handyman'], zone: 'south', activeJobs: 2, rating: 4.7 },
    { id: 'tech-mia', name: 'Mia Chen', skills: ['cleaning', 'handyman'], zone: 'central', activeJobs: 0, rating: 5.0 },
    { id: 'tech-john', name: 'John Miller', skills: ['plumbing', 'hvac'], zone: 'north', activeJobs: 3, rating: 4.6 }
  ];

  function hashString(str) {
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < str.length; i++) {
      h1 ^= str.charCodeAt(i); h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ str.charCodeAt(i), 0x85ebca6b) >>> 0;
    }
    return ('0000000' + h1.toString(16)).slice(-8) + ('0000000' + h2.toString(16)).slice(-8);
  }
  function round2(n) { return Math.round(n * 100) / 100; }
  function normPhone(p) { return String(p || '').replace(/[^\d+]/g, ''); }

  function classify(lead) {
    var text = (String(lead.service || '') + ' ' + String(lead.description || '')).toLowerCase();
    var service = CATALOG[lead.service] ? lead.service : null;
    if (!service) {
      if (/plumb|pipe|drain|leak|water heater|toilet/.test(text)) service = 'plumbing';
      else if (/hvac|ac |air condition|furnace|heat|cooling/.test(text)) service = 'hvac';
      else if (/electric|power|wiring|breaker|spark/.test(text)) service = 'electrical';
      else if (/clean/.test(text)) service = 'cleaning';
      else service = 'handyman';
    }
    var urgency = 'normal';
    if (EMERGENCY.some(function (w) { return text.indexOf(w) >= 0; })) urgency = 'emergency';
    else if (HIGH.some(function (w) { return text.indexOf(w) >= 0; })) urgency = 'high';
    var score = 40;
    if (urgency === 'emergency') score += 35; else if (urgency === 'high') score += 20;
    if (lead.address) score += 10;
    if (lead.preferredWindow) score += 10;
    if (String(lead.description || '').length > 40) score += 5;
    return { service: service, urgency: urgency, score: Math.min(score, 100),
             slaHours: urgency === 'emergency' ? 2 : urgency === 'high' ? 8 : CATALOG[service].slaHours };
  }

  function validateLead(lead, key) {
    var e = [];
    if (!key || String(key).length < 8) e.push('Idempotency-Key is required (min 8 chars).');
    if (!lead || !String(lead.customer || '').trim()) e.push('customer is required.');
    if (!lead || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(lead.email || ''))) e.push('a valid email is required.');
    if (!lead || normPhone(lead.phone).length < 10) e.push('a valid phone is required.');
    if (!lead || !String(lead.address || '').trim()) e.push('service address is required.');
    if (!lead || !String(lead.description || '').trim()) e.push('job description is required.');
    if (lead && lead.service && !CATALOG[lead.service]) e.push('unknown service. Use: ' + Object.keys(CATALOG).join(', ') + '.');
    return e;
  }
  function canonicalLead(lead) {
    return JSON.stringify({
      customer: String(lead.customer || '').trim().toLowerCase(),
      email: String(lead.email || '').trim().toLowerCase(),
      phone: normPhone(lead.phone),
      address: String(lead.address || '').trim().toLowerCase(),
      service: lead.service || '', description: String(lead.description || '').trim().toLowerCase(),
      zone: lead.zone || 'central', preferredWindow: lead.preferredWindow || ''
    });
  }
  /* Server-side pricing. Client-sent prices/totals are never trusted. */
  function priceJob(service, laborHours, parts, discountPct, taxRate) {
    var c = CATALOG[service];
    var labor = round2(Math.max(0, Number(laborHours || 0)) * c.hourly);
    var partsTotal = round2((parts || []).reduce(function (s, p) {
      return s + Number(p.qty || 0) * Number(p.unitPrice || 0); }, 0));
    var subtotal = round2(c.callout + labor + partsTotal);
    var discount = round2(subtotal * Number(discountPct || 0) / 100);
    var tax = round2((subtotal - discount) * taxRate);
    return { callout: c.callout, labor: labor, parts: partsTotal, subtotal: subtotal,
             discount: discount, tax: tax, total: round2(subtotal - discount + tax) };
  }
  function backoffDelayMs(attempt, base, cap, seed) {
    return Math.min(base * Math.pow(2, attempt - 1), cap) +
      (parseInt(hashString(seed + ':' + attempt).slice(0, 4), 16) % 250);
  }
  function pickTechnician(techs, service, zone) {
    var skill = CATALOG[service].skill;
    var eligible = techs.filter(function (t) { return t.skills.indexOf(skill) >= 0; });
    if (!eligible.length) return null;
    eligible.sort(function (a, b) {
      var za = a.zone === zone ? 0 : 1, zb = b.zone === zone ? 0 : 1;
      if (za !== zb) return za - zb;                       // same zone first (less travel)
      if (a.activeJobs !== b.activeJobs) return a.activeJobs - b.activeJobs; // load balance
      return b.rating - a.rating;
    });
    return eligible[0];
  }

  function Engine(opts) {
    opts = opts || {};
    this.batchSize = opts.batchSize || 5;
    this.maxRetries = opts.maxRetries || 3;
    this.baseDelayMs = opts.baseDelayMs || 500;
    this.capDelayMs = opts.capDelayMs || 8000;
    this.taxRate = opts.taxRate != null ? opts.taxRate : 0.05;
    this.approvalThreshold = opts.approvalThreshold || 500; // invoice/discount human gate
    this.sender = opts.sender || function () { return true; };
    this.techs = JSON.parse(JSON.stringify(opts.techs || DEFAULT_TECHS));
    this.store = new Map(); this.jobs = []; this.invoices = [];
    this.notifyQueue = []; this.dlq = []; this.events = [];
    this.stats = { leads: 0, duplicatesBlocked: 0, conflicts: 0, batches: 0, retries: 0, reviews: 0 };
    this.batchSeq = 0;
  }
  Engine.prototype.log = function (type, msg) {
    this.events.push({ type: type, message: msg, at: new Date().toISOString() });
  };
  Engine.prototype.transition = function (job, to) {
    if ((TRANSITIONS[job.status] || []).indexOf(to) < 0) {
      var e = new Error('Invalid transition ' + job.status + ' -> ' + to + ' for ' + job.id);
      e.code = 409; throw e;
    }
    job.status = to; job.history.push({ to: to, at: new Date().toISOString() });
    this.log('state', job.id + ' -> ' + to);
  };

  Engine.prototype.submitLead = function (lead, key) {
    var errors = validateLead(lead, key);
    if (errors.length) { var e = new Error(errors.join(' ')); e.code = 422; e.errors = errors; throw e; }
    var payloadHash = hashString(canonicalLead(lead));
    var existing = this.store.get(key);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        this.stats.conflicts++;
        var c = new Error('Idempotency-Key already used with a different payload.'); c.code = 409; throw c;
      }
      this.stats.duplicatesBlocked++;
      this.log('duplicate', 'Duplicate lead blocked. Returned ' + existing.job.id + '. No second job created.');
      return { duplicate: true, statusCode: 200, job: existing.job };
    }
    // Natural dedupe: same phone + address + service already open = same request resent.
    var cls = classify(lead);
    var open = this.jobs.filter(function (j) {
      return ['PAID', 'CANCELLED'].indexOf(j.status) < 0 &&
        normPhone(j.phone) === normPhone(lead.phone) &&
        j.address.trim().toLowerCase() === String(lead.address).trim().toLowerCase() &&
        j.service === cls.service;
    })[0];
    if (open) {
      this.stats.duplicatesBlocked++;
      this.log('duplicate', 'Open job ' + open.id + ' already exists for this phone/address/service. No duplicate job.');
      this.store.set(key, { payloadHash: payloadHash, job: open });
      return { duplicate: true, statusCode: 200, job: open };
    }
    var tech = pickTechnician(this.techs, cls.service, lead.zone || 'central');
    var estimate = priceJob(cls.service, 1, [], 0, this.taxRate);
    var job = {
      id: 'JOB-' + hashString(key).slice(0, 8).toUpperCase(),
      idempotencyKey: key, customer: lead.customer, email: lead.email, phone: lead.phone,
      address: lead.address, zone: lead.zone || 'central', description: lead.description,
      service: cls.service, urgency: cls.urgency, score: cls.score, slaHours: cls.slaHours,
      preferredWindow: lead.preferredWindow || 'Next available',
      technician: tech ? { id: tech.id, name: tech.name } : null,
      estimate: estimate, status: 'NEW', history: [], invoice: null,
      createdAt: new Date().toISOString()
    };
    if (tech) tech.activeJobs++;
    this.store.set(key, { payloadHash: payloadHash, job: job });
    this.jobs.push(job); this.stats.leads++;
    this.transition(job, 'QUALIFIED');
    this.transition(job, 'SCHEDULED');
    this.log('lead', job.id + ' ' + CATALOG[cls.service].label + ' (' + cls.urgency + ', score ' + cls.score +
      ', SLA ' + cls.slaHours + 'h) assigned to ' + (tech ? tech.name : 'unassigned queue') +
      '. Estimate $' + estimate.total.toFixed(2) + '.');
    this.queueNotification(job, 'confirmation',
      'Hi ' + job.customer + ', your ' + CATALOG[cls.service].label + ' job ' + job.id +
      ' is scheduled (' + job.preferredWindow + '). Technician: ' + (tech ? tech.name : 'to be confirmed') + '.');
    return { duplicate: false, statusCode: 202, job: job };
  };

  Engine.prototype.queueNotification = function (job, kind, text) {
    var n = { id: 'NTF-' + hashString(job.id + kind + text).slice(0, 8).toUpperCase(),
              jobId: job.id, kind: kind, to: job.email, text: text, attempts: [], status: 'QUEUED' };
    this.notifyQueue.push(n);
    this.log('queued', kind + ' notification queued for ' + job.id + ' (' + this.notifyQueue.length + '/' + this.batchSize + ' in batch).');
    return n;
  };
  Engine.prototype.deliver = function (n) {
    for (var a = 1; a <= this.maxRetries; a++) {
      var ok = false, err = null;
      try { ok = this.sender(n, a) !== false; } catch (ex) { err = ex.message; }
      if (ok) { n.attempts.push({ attempt: a, result: 'sent' }); n.status = 'SENT';
        this.log('sent', n.kind + ' for ' + n.jobId + ' delivered on attempt ' + a + '.'); return true; }
      var delay = a < this.maxRetries ? backoffDelayMs(a, this.baseDelayMs, this.capDelayMs, n.id) : 0;
      n.attempts.push({ attempt: a, result: 'failed', error: err || 'provider error', retryInMs: delay });
      if (a < this.maxRetries) { this.stats.retries++;
        this.log('retry', n.kind + ' for ' + n.jobId + ' failed (attempt ' + a + '). Backoff ' + delay + ' ms.'); }
    }
    n.status = 'FAILED_DLQ'; this.dlq.push(n);
    this.log('dlq', n.kind + ' for ' + n.jobId + ' parked in DLQ after ' + this.maxRetries + ' attempts.');
    return false;
  };
  /* Batching: flush at batchSize, or schedule trigger flushes partial batch.
     Per-item delivery: one failure never blocks the batch. */
  Engine.prototype.flushNotifications = function (reason) {
    var out = [];
    while (this.notifyQueue.length) {
      var batch = this.notifyQueue.splice(0, this.batchSize);
      this.batchSeq++; this.stats.batches++;
      this.log('batch', 'Flushing BATCH-' + this.batchSeq + ' (' + batch.length + ' notifications). Reason: ' + (reason || 'manual') + '.');
      for (var i = 0; i < batch.length; i++) out.push({ notification: batch[i], delivered: this.deliver(batch[i]) });
    }
    return out;
  };
  Engine.prototype.replayDlq = function () {
    var items = this.dlq.splice(0, this.dlq.length), self = this;
    return items.map(function (n) { n.attempts = []; self.log('replay', 'Replaying ' + n.kind + ' for ' + n.jobId + ' from DLQ.');
      return { notification: n, delivered: self.deliver(n) }; });
  };

  Engine.prototype.advance = function (jobId, to) {
    var job = this.jobs.filter(function (j) { return j.id === jobId; })[0];
    if (!job) { var e = new Error('Job not found: ' + jobId); e.code = 404; throw e; }
    this.transition(job, to);
    if (to === 'DISPATCHED') this.queueNotification(job, 'on-the-way',
      'Your technician ' + (job.technician ? job.technician.name : '') + ' is on the way for ' + job.id + '.');
    if (to === 'CANCELLED' && job.technician) {
      var t = this.techs.filter(function (x) { return x.id === job.technician.id; })[0];
      if (t && t.activeJobs > 0) t.activeJobs--;
    }
    return job;
  };

  /* Invoice only after COMPLETED. Totals recomputed server-side from catalog.
     High value or big discount needs human approval before sending. */
  Engine.prototype.completeAndInvoice = function (jobId, work) {
    work = work || {};
    var job = this.jobs.filter(function (j) { return j.id === jobId; })[0];
    if (!job) { var e = new Error('Job not found: ' + jobId); e.code = 404; throw e; }
    if (job.invoice) { // idempotent completion webhook retry
      this.stats.duplicatesBlocked++;
      this.log('duplicate', 'Completion retried for ' + job.id + '. Existing ' + job.invoice.number + ' returned, no second invoice.');
      return { duplicate: true, job: job, invoice: job.invoice };
    }
    if (job.status !== 'COMPLETED') {
      var e2 = new Error('Invoice blocked: job must be COMPLETED first (now ' + job.status + ').'); e2.code = 409; throw e2;
    }
    var discountPct = Number(work.discountPct || 0);
    if (discountPct < 0 || discountPct > 50) { var e3 = new Error('discountPct must be 0-50.'); e3.code = 422; throw e3; }
    (work.parts || []).forEach(function (p, i) {
      if (!String(p.name || '').trim() || Number(p.qty) <= 0 || Number(p.unitPrice) < 0) {
        var e4 = new Error('parts[' + i + '] is invalid.'); e4.code = 422; throw e4;
      }
    });
    var totals = priceJob(job.service, work.laborHours != null ? work.laborHours : 1,
                          work.parts || [], discountPct, this.taxRate);
    var needsApproval = totals.total >= this.approvalThreshold || discountPct > 15;
    var invoice = {
      number: 'INV-' + hashString(job.idempotencyKey).slice(0, 8).toUpperCase(),
      jobId: job.id, customer: job.customer, email: job.email, service: job.service,
      laborHours: work.laborHours != null ? work.laborHours : 1, parts: work.parts || [],
      discountPct: discountPct, totals: totals,
      status: needsApproval ? 'PENDING_APPROVAL' : 'SENT',
      paymentLink: 'https://pay.example/invoice/' + hashString(job.idempotencyKey).slice(0, 8),
      createdAt: new Date().toISOString()
    };
    job.invoice = invoice; this.invoices.push(invoice);
    this.transition(job, 'INVOICED');
    if (needsApproval) this.log('approval', invoice.number + ' total $' + totals.total.toFixed(2) +
      ' needs human approval before sending (threshold $' + this.approvalThreshold + ' / discount >15%).');
    else this.queueNotification(job, 'invoice',
      'Invoice ' + invoice.number + ' for ' + job.id + ': $' + totals.total.toFixed(2) + '. Pay: ' + invoice.paymentLink);
    return { duplicate: false, job: job, invoice: invoice, needsApproval: needsApproval };
  };
  Engine.prototype.approveInvoice = function (jobId) {
    var job = this.jobs.filter(function (j) { return j.id === jobId; })[0];
    if (!job || !job.invoice || job.invoice.status !== 'PENDING_APPROVAL') {
      var e = new Error('No pending-approval invoice for ' + jobId); e.code = 409; throw e;
    }
    job.invoice.status = 'SENT';
    this.log('approval', job.invoice.number + ' approved by human. Sending.');
    this.queueNotification(job, 'invoice',
      'Invoice ' + job.invoice.number + ' for ' + job.id + ': $' + job.invoice.totals.total.toFixed(2) + '. Pay: ' + job.invoice.paymentLink);
    return job.invoice;
  };
  Engine.prototype.markPaid = function (jobId) {
    var job = this.jobs.filter(function (j) { return j.id === jobId; })[0];
    if (!job) { var e = new Error('Job not found: ' + jobId); e.code = 404; throw e; }
    this.transition(job, 'PAID');
    if (job.invoice) job.invoice.status = 'PAID';
    if (job.technician) { var t = this.techs.filter(function (x) { return x.id === job.technician.id; })[0];
      if (t && t.activeJobs > 0) t.activeJobs--; }
    this.stats.reviews++;
    this.queueNotification(job, 'review-request',
      'Thanks ' + job.customer + '! Payment received for ' + job.id + '. Please leave us a review.');
    return job;
  };

  return { Engine: Engine, CATALOG: CATALOG, TRANSITIONS: TRANSITIONS, classify: classify,
           validateLead: validateLead, priceJob: priceJob, pickTechnician: pickTechnician,
           backoffDelayMs: backoffDelayMs, hashString: hashString };
});
