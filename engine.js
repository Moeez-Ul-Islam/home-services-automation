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
  /* Own-property check: 'constructor'/'__proto__' must never pass as a
     service just because they exist on Object.prototype. */
  function hasOwn(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function normService(s) { return typeof s === 'string' ? s.trim().toLowerCase() : ''; }
  function normText(s) { return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
  /* '12  Oak St.' and '12 Oak St' are the same house for dedupe. */
  function normAddress(s) { return normText(s).replace(/[.,#]/g, '').replace(/\s+/g, ' ').trim(); }
  /* Transitions a human/API may request directly. NEW/QUALIFIED/SCHEDULED
     are system steps; INVOICED/PAID only happen through invoice/payment
     flows, never by advancing past them. */
  var MANUAL_TRANSITIONS = ['DISPATCHED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];

  function classify(lead) {
    lead = lead && typeof lead === 'object' ? lead : {};
    var text = (String(lead.service || '') + ' ' + String(lead.description || '')).toLowerCase();
    var wanted = normService(lead.service);
    var service = hasOwn(CATALOG, wanted) ? wanted : null;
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

  /* Strict shape validation, shared by the website form (loaded via
     /engine.js), the backend and (mirrored) n8n. Wrong types are rejected,
     never stringified into '[object Object]'. Obvious junk is rejected too:
     fake phone patterns (1111111111, 1234567890, 1212121212), a local
     number with no country code, digit-only names, addresses with no house
     number and one-word descriptions. A plausible-looking but wrong number
     can only be caught by SMS/email verification, which needs a provider. */
  function isFakeDigits(digits) {
    if (/^(\d)\1+$/.test(digits)) return true;               // 1111111111
    if (new Set(digits).size <= 2) return true;              // 1112221112
    for (var period = 1; period <= 3; period++) {            // 1212121212
      var repeated = true;
      for (var i = period; i < digits.length; i++)
        if (digits[i] !== digits[i - period]) { repeated = false; break; }
      if (repeated) return true;
    }
    var core = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits;
    var asc = true, desc = true;
    for (var j = 1; j < core.length; j++) {
      var diff = Number(core[j]) - Number(core[j - 1]);
      if (diff !== 1 && !(core[j - 1] === '9' && core[j] === '0')) asc = false;
      if (diff !== -1 && !(core[j - 1] === '0' && core[j] === '9')) desc = false;
    }
    return asc || desc;                                      // 1234567890
  }
  function phoneProblem(rawPhone) {
    var phone = typeof rawPhone === 'string'
      ? rawPhone.trim().replace(/(?:ext\.?|x)\s*\d{1,6}$/i, '').trim() : '';
    if (!/^\+?[\d\s().-]+$/.test(phone))
      return 'Enter a valid phone number, for example +1 415 867 2233.';
    var digits = phone.replace(/\D/g, '');
    var international = phone[0] === '+';
    if (digits.length < 10 || digits.length > 15 || isFakeDigits(digits))
      return 'Enter a real phone number. Repeated or sequential digits are not accepted.';
    if (international && digits[0] === '0')
      return 'Enter a valid phone number with country code, for example +92 320 1234567.';
    var nanp = null;
    if (international && digits[0] === '1') {
      if (digits.length !== 11) return 'A +1 number must have 10 digits after the country code.';
      nanp = digits.slice(1);
    } else if (!international) {
      if (digits.length === 10) nanp = digits;
      else if (digits.length === 11 && digits[0] === '1') nanp = digits.slice(1);
      else return 'Include your country code, for example +92 320 1234567.';
    }
    if (nanp && (!/^[2-9]/.test(nanp) || !/^[2-9]/.test(nanp.slice(3)) || nanp.slice(1, 3) === '11'))
      return 'Enter a valid phone number, for example +1 415 867 2233.';
    return null;
  }
  function validateLead(lead, key) {
    var e = [];
    if (typeof key !== 'string' || key.trim().length < 8 || key.length > 128)
      e.push('Idempotency-Key is required (8-128 chars).');
    if (!lead || typeof lead !== 'object' || Array.isArray(lead)) {
      e.push('lead must be an object.'); return e;
    }
    function reqStr(field, max, label) {
      if (typeof lead[field] !== 'string' || !lead[field].trim()) e.push(label + ' is required.');
      else if (lead[field].length > max) e.push(label + ' is too long (max ' + max + ' chars).');
    }
    function optStr(field, max) {
      if (lead[field] != null && (typeof lead[field] !== 'string' || lead[field].length > max))
        e.push(field + ' must be a string (max ' + max + ' chars).');
    }
    reqStr('customer', 200, 'customer');
    if (typeof lead.customer === 'string' && lead.customer.trim()) {
      var name = lead.customer.trim();
      if (/[\u0000-\u001f\u007f]/.test(lead.customer))
        e.push('customer must be a single line without control characters.');
      else if (name.length < 2 || !/\p{L}/u.test(name) || /\d/.test(name) ||
               /^(.)\1+$/.test(name.replace(/\s/g, '')))
        e.push('Enter your real full name (letters only).');
    }
    reqStr('address', 500, 'service address');
    if (typeof lead.address === 'string' && lead.address.trim()) {
      var address = lead.address.trim();
      if (address.length < 8 || !/\d/.test(address) || !/\p{L}/u.test(address) ||
          /^(.)\1+$/.test(address.replace(/\s/g, '')))
        e.push('Enter a full service address with house number and street name.');
    }
    reqStr('description', 2000, 'job description');
    if (typeof lead.description === 'string' && lead.description.trim()) {
      var description = lead.description.trim();
      if (description.length < 10 || description.split(/\s+/).length < 2 ||
          !/\p{L}/u.test(description) || /^(.)\1+$/.test(description.replace(/\s/g, '')))
        e.push('Describe the problem in at least 10 characters.');
    }
    optStr('zone', 100); optStr('preferredWindow', 200); optStr('service', 50);
    if (typeof lead.zone === 'string' && lead.zone.trim() &&
        ['central', 'north', 'south'].indexOf(lead.zone.trim().toLowerCase()) === -1)
      e.push('zone must be central, north or south.');
    var email = typeof lead.email === 'string' ? lead.email.trim() : '';
    if (email.length > 254 || email.split('@')[0].length > 64 ||
        !/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/.test(email))
      e.push('Enter a valid email address.');
    var problem = phoneProblem(lead.phone);
    if (problem) e.push(problem);
    if (lead.service != null && String(lead.service).trim() !== '' &&
        !hasOwn(CATALOG, normService(lead.service)))
      e.push('unknown service. Use: ' + Object.keys(CATALOG).join(', ') + '.');
    return e;
  }
  function canonicalLead(lead) {
    return JSON.stringify({
      customer: normText(lead.customer),
      email: String(lead.email || '').trim().toLowerCase(),
      phone: normPhone(lead.phone),
      address: normAddress(lead.address),
      service: normService(lead.service), description: normText(lead.description),
      zone: normText(lead.zone) || 'central', preferredWindow: normText(lead.preferredWindow)
    });
  }
  /* Server-side pricing. Client-sent prices/totals are never trusted.
     Non-finite or negative inputs throw instead of producing a NaN total
     that silently slips past the approval threshold. */
  function priceJob(service, laborHours, parts, discountPct, taxRate) {
    if (!hasOwn(CATALOG, service)) { var e0 = new Error('unknown service: ' + service); e0.code = 422; throw e0; }
    var c = CATALOG[service];
    var laborH = Number(laborHours == null ? 0 : laborHours);
    var disc = Number(discountPct == null ? 0 : discountPct);
    var taxR = Number(taxRate == null ? 0 : taxRate);
    if (!Number.isFinite(laborH) || laborH < 0 || laborH > 1000 ||
        !Number.isFinite(disc) || disc < 0 || disc > 100 ||
        !Number.isFinite(taxR) || taxR < 0 || taxR > 0.5 || !Array.isArray(parts || [])) {
      var e1 = new Error('invalid pricing inputs.'); e1.code = 422; throw e1;
    }
    var labor = round2(laborH * c.hourly);
    var partsTotal = round2((parts || []).reduce(function (s, p) {
      var qty = Number(p && p.qty), unit = Number(p && p.unitPrice);
      if (!Number.isFinite(qty) || !Number.isFinite(unit) || qty < 0 || unit < 0) {
        var e2 = new Error('invalid part pricing.'); e2.code = 422; throw e2;
      }
      return s + qty * unit; }, 0));
    var subtotal = round2(c.callout + labor + partsTotal);
    var discount = round2(subtotal * disc / 100);
    var tax = round2((subtotal - discount) * taxR);
    var totals = { callout: c.callout, labor: labor, parts: partsTotal, subtotal: subtotal,
             discount: discount, tax: tax, total: round2(subtotal - discount + tax) };
    if (!Number.isFinite(totals.total) || totals.total < 0) {
      var e3 = new Error('invoice total is not a valid amount.'); e3.code = 422; throw e3;
    }
    return totals;
  }
  function backoffDelayMs(attempt, base, cap, seed) {
    return Math.min(base * Math.pow(2, attempt - 1), cap) +
      (parseInt(hashString(seed + ':' + attempt).slice(0, 4), 16) % 250);
  }
  function pickTechnician(techs, service, zone) {
    if (!hasOwn(CATALOG, service) || !Array.isArray(techs)) return null;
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
        normAddress(j.address) === normAddress(lead.address) &&
        j.service === cls.service;
    })[0];
    if (open) {
      this.stats.duplicatesBlocked++;
      this.log('duplicate', 'Open job ' + open.id + ' already exists for this phone/address/service. No duplicate job.');
      this.store.set(key, { payloadHash: payloadHash, job: open });
      return { duplicate: true, statusCode: 200, job: open };
    }
    var zone = normText(lead.zone) || 'central';
    var tech = pickTechnician(this.techs, cls.service, zone);
    var estimate = priceJob(cls.service, 1, [], 0, this.taxRate);
    var job = {
      id: 'JOB-' + hashString(key).slice(0, 8).toUpperCase(),
      idempotencyKey: key, customer: lead.customer.trim(), email: lead.email.trim(), phone: lead.phone.trim(),
      address: lead.address.trim(), zone: zone, description: lead.description.trim(),
      service: cls.service, urgency: cls.urgency, score: cls.score, slaHours: cls.slaHours,
      preferredWindow: (lead.preferredWindow || '').trim() || 'Next available',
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
    if (MANUAL_TRANSITIONS.indexOf(to) < 0) {
      var e2 = new Error('advance only allows: ' + MANUAL_TRANSITIONS.join(', ') +
        '. INVOICED/PAID happen through invoice and payment flows.');
      e2.code = hasOwn(TRANSITIONS, to) ? 409 : 422; throw e2;
    }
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
    if (!work || typeof work !== 'object' || Array.isArray(work)) {
      var e0 = new Error('work must be an object.'); e0.code = 422; throw e0;
    }
    var discountPct = Number(work.discountPct == null ? 0 : work.discountPct);
    if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 50) { var e3 = new Error('discountPct must be 0-50.'); e3.code = 422; throw e3; }
    var laborHours = work.laborHours != null ? Number(work.laborHours) : 1;
    if (!Number.isFinite(laborHours) || laborHours < 0 || laborHours > 100) { var e5 = new Error('laborHours must be 0-100.'); e5.code = 422; throw e5; }
    if (work.parts != null && !Array.isArray(work.parts)) { var e6 = new Error('parts must be an array.'); e6.code = 422; throw e6; }
    if ((work.parts || []).length > 100) { var e7 = new Error('parts is limited to 100 items.'); e7.code = 422; throw e7; }
    (work.parts || []).forEach(function (p, i) {
      if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 200 ||
          !Number.isFinite(Number(p.qty)) || Number(p.qty) <= 0 || Number(p.qty) > 10000 ||
          !Number.isFinite(Number(p.unitPrice)) || Number(p.unitPrice) < 0 || Number(p.unitPrice) > 1e6) {
        var e4 = new Error('parts[' + i + '] is invalid.'); e4.code = 422; throw e4;
      }
    });
    var totals = priceJob(job.service, laborHours,
                          work.parts || [], discountPct, this.taxRate);
    var needsApproval = totals.total >= this.approvalThreshold || discountPct > 15;
    var invoice = {
      number: 'INV-' + hashString(job.idempotencyKey).slice(0, 8).toUpperCase(),
      jobId: job.id, customer: job.customer, email: job.email, service: job.service,
      laborHours: laborHours, parts: work.parts || [],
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
    if (job.invoice && job.invoice.status === 'PENDING_APPROVAL') {
      var e2 = new Error('Invoice is pending human approval and cannot be marked paid yet.'); e2.code = 409; throw e2;
    }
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
           validateLead: validateLead, phoneProblem: phoneProblem, priceJob: priceJob, pickTechnician: pickTechnician,
           backoffDelayMs: backoffDelayMs, hashString: hashString,
           normAddress: normAddress, normService: normService, normText: normText,
           MANUAL_TRANSITIONS: MANUAL_TRANSITIONS };
});
