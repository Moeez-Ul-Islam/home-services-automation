'use strict';
/* Business service on top of the database. Reuses the tested classifier,
   pricing and technician-pick logic from engine.js so the demo, the n8n
   workflow and this backend can never drift apart. */
const crypto = require('crypto');
const { classify, validateLead, priceJob, pickTechnician, backoffDelayMs, CATALOG, TRANSITIONS,
        normAddress, normService, normText, MANUAL_TRANSITIONS } = require('../engine.js');
const { tx } = require('./db');

const nowIso = () => new Date().toISOString();
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const normPhone = p => String(p || '').replace(/[^\d+]/g, '');
function err(code, message) { const e = new Error(message); e.code = code; return e; }

function canonicalLead(lead) {
  return JSON.stringify({
    customer: normText(lead.customer),
    email: String(lead.email || '').trim().toLowerCase(),
    phone: normPhone(lead.phone),
    address: normAddress(lead.address),
    service: normService(lead.service), description: normText(lead.description),
    zone: normText(lead.zone) || 'central', preferredWindow: normText(lead.preferredWindow),
  });
}

class Service {
  constructor(db, cfg, sender) {
    this.db = db; this.cfg = cfg;
    this.sender = sender || (async () => true);
  }
  audit(type, message, jobId, actor) {
    this.db.prepare('INSERT INTO audit_events(type,message,job_id,actor,at) VALUES (?,?,?,?,?)')
      .run(type, message, jobId || null, actor || null, nowIso());
  }
  techsWithLoad() {
    const rows = this.db.prepare('SELECT * FROM technicians WHERE active=1').all();
    return rows.map(t => ({
      id: t.id, name: t.name, skills: JSON.parse(t.skills), zone: t.zone, rating: t.rating,
      activeJobs: this.db.prepare(
        "SELECT COUNT(*) c FROM jobs WHERE technician_id=? AND status NOT IN ('PAID','CANCELLED')").get(t.id).c,
    }));
  }
  jobView(row) {
    if (!row) return null;
    const tech = row.technician_id
      ? this.db.prepare('SELECT id,name FROM technicians WHERE id=?').get(row.technician_id) : null;
    const inv = this.db.prepare('SELECT * FROM invoices WHERE job_id=?').get(row.id);
    return {
      id: row.id, customer: row.customer, email: row.email, phone: row.phone,
      address: row.address, zone: row.zone, description: row.description,
      service: row.service, urgency: row.urgency, score: row.score, slaHours: row.sla_hours,
      preferredWindow: row.preferred_window, status: row.status,
      technician: tech || null, estimate: JSON.parse(row.estimate_json),
      invoice: inv ? this.invoiceView(inv) : null,
      history: this.db.prepare('SELECT to_status AS "to", actor, at FROM job_history WHERE job_id=? ORDER BY id').all(row.id),
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
  invoiceView(inv) {
    return { number: inv.number, jobId: inv.job_id, customer: inv.customer, email: inv.email,
      service: inv.service, laborHours: inv.labor_hours, parts: JSON.parse(inv.parts_json),
      discountPct: inv.discount_pct, totals: JSON.parse(inv.totals_json),
      status: inv.status, createdAt: inv.created_at };
  }
  getJobRow(id) { return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id); }
  transition(row, to, actor) {
    if (!(TRANSITIONS[row.status] || []).includes(to))
      throw err(409, `Invalid transition ${row.status} -> ${to} for ${row.id}`);
    this.db.prepare('UPDATE jobs SET status=?, updated_at=? WHERE id=?').run(to, nowIso(), row.id);
    this.db.prepare('INSERT INTO job_history(job_id,to_status,actor,at) VALUES (?,?,?,?)')
      .run(row.id, to, actor || null, nowIso());
    row.status = to;
    this.audit('state', `${row.id} -> ${to}`, row.id, actor);
  }
  queueNotification(job, kind, body) {
    const id = 'NTF-' + sha256(job.id + kind + body).slice(0, 16).toUpperCase();
    const info = this.db.prepare(`INSERT OR IGNORE INTO notifications(id,job_id,kind,recipient,body,status,attempts,next_attempt_at,created_at)
      VALUES (?,?,?,?,?,'QUEUED',0,0,?)`).run(id, job.id, kind, job.email, body, nowIso());
    if (info.changes) this.audit('queued', `${kind} notification queued for ${job.id}.`, job.id);
    return id;
  }

  /* Replay check used by the HTTP layer so an idempotent retry (the exact
     request a client SHOULD resend after a timeout) is not charged against
     the new-lead creation rate limit. Returns the duplicate result, throws
     409 on key reuse with a different payload, or null for a new lead.
     submitLead re-checks inside its transaction, so concurrent first
     submissions still create exactly one job. */
  peekLead(lead, key, actor) {
    if (!lead || typeof lead !== 'object' || Array.isArray(lead)) throw err(422, 'Lead must be a JSON object.');
    const errors = validateLead(lead, key);
    if (errors.length) { const e = err(422, errors.join(' ')); e.errors = errors; throw e; }
    const payloadHash = sha256(canonicalLead(lead));
    const existing = this.db.prepare('SELECT * FROM jobs WHERE idempotency_key=?').get(key);
    if (existing) {
      if (existing.payload_hash !== payloadHash)
        throw err(409, 'Idempotency-Key already used with a different payload.');
      this.audit('duplicate', `Duplicate lead blocked. Returned ${existing.id}.`, existing.id, actor);
      return { duplicate: true, statusCode: 200, job: this.jobView(existing) };
    }
    const cls = classify(lead);
    const open = this.db.prepare(`SELECT * FROM jobs WHERE phone_norm=? AND address_norm=? AND service=?
      AND status NOT IN ('PAID','CANCELLED') ORDER BY created_at LIMIT 1`)
      .get(normPhone(lead.phone), normAddress(lead.address), cls.service);
    if (open) {
      this.audit('duplicate', `Open job ${open.id} already exists for this phone/address/service.`, open.id, actor);
      return { duplicate: true, statusCode: 200, job: this.dedupeView(open, lead) };
    }
    return null;
  }
  /* Natural dedupe matches on phone+address+service, which a different
     person can know. Only the matching email gets the full job (with PII);
     anyone else learns only that an open job exists. */
  dedupeView(row, lead) {
    if (String(row.email).trim().toLowerCase() === String(lead.email || '').trim().toLowerCase())
      return this.jobView(row);
    return { id: row.id, status: row.status, service: row.service };
  }

  submitLead(lead, key, actor) {
    if (!lead || typeof lead !== 'object' || Array.isArray(lead)) throw err(422, 'Lead must be a JSON object.');
    const errors = validateLead(lead, key);
    if (errors.length) { const e = err(422, errors.join(' ')); e.errors = errors; throw e; }
    const payloadHash = sha256(canonicalLead(lead));
    return tx(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM jobs WHERE idempotency_key=?').get(key);
      if (existing) {
        if (existing.payload_hash !== payloadHash)
          throw err(409, 'Idempotency-Key already used with a different payload.');
        this.audit('duplicate', `Duplicate lead blocked. Returned ${existing.id}.`, existing.id, actor);
        return { duplicate: true, statusCode: 200, job: this.jobView(existing) };
      }
      const cls = classify(lead);
      const open = this.db.prepare(`SELECT * FROM jobs WHERE phone_norm=? AND address_norm=? AND service=?
        AND status NOT IN ('PAID','CANCELLED') ORDER BY created_at LIMIT 1`)
        .get(normPhone(lead.phone), normAddress(lead.address), cls.service);
      if (open) {
        this.audit('duplicate', `Open job ${open.id} already exists for this phone/address/service.`, open.id, actor);
        return { duplicate: true, statusCode: 200, job: this.dedupeView(open, lead) };
      }
      // Backpressure: if the notification queue is saturated (provider down
      // for a long time), refuse NEW leads with 503 + Retry-After instead of
      // growing the queue without bound. Duplicates above still succeed.
      const queued = this.db.prepare(
        "SELECT COUNT(*) c FROM notifications WHERE status IN ('QUEUED','SENDING')").get().c;
      if (queued >= (this.cfg.maxQueuedNotifications || 10000)) {
        const e = err(503, 'Notification queue is saturated. Retry later.');
        e.retryAfterSec = 60; throw e;
      }
      const zone = normText(lead.zone) || 'central';
      const tech = pickTechnician(this.techsWithLoad().filter(t => t.activeJobs < (this.cfg.maxOpenJobsPerTech || 10)), cls.service, zone);
      const estimate = priceJob(cls.service, 1, [], 0, this.cfg.taxRate);
      const id = 'JOB-' + sha256(key).slice(0, 16).toUpperCase();
      const at = nowIso();
      this.db.prepare(`INSERT INTO jobs(id,idempotency_key,payload_hash,customer,email,phone,phone_norm,
        address,address_norm,zone,description,service,urgency,score,sla_hours,preferred_window,
        technician_id,status,estimate_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, key, payloadHash, lead.customer.trim(), lead.email.trim(), lead.phone.trim(), normPhone(lead.phone),
        lead.address.trim(), normAddress(lead.address), zone,
        lead.description.trim(), cls.service, cls.urgency, cls.score, cls.slaHours,
        (lead.preferredWindow || '').trim() || 'Next available', tech ? tech.id : null, 'NEW',
        JSON.stringify(estimate), at, at);
      const row = this.getJobRow(id);
      this.transition(row, 'QUALIFIED', actor);
      this.transition(row, 'SCHEDULED', actor);
      this.audit('lead', `${id} ${CATALOG[cls.service].label} (${cls.urgency}, score ${cls.score}, SLA ${cls.slaHours}h) assigned to ${tech ? tech.name : 'unassigned queue'}. Estimate $${estimate.total.toFixed(2)}.`, id, actor);
      this.queueNotification(row, 'confirmation',
        `Hi ${row.customer}, your ${CATALOG[cls.service].label} job ${id} is scheduled (${row.preferred_window}). Technician: ${tech ? tech.name : 'to be confirmed'}.`);
      return { duplicate: false, statusCode: 202, job: this.jobView(row) };
    });
  }

  advance(jobId, to, actor) {
    /* INVOICED/PAID are reached only through completeAndInvoice/markPaid.
       Allowing them here would let any dispatcher/technician skip the
       invoice, the approval gate and the payment record entirely. */
    if (!MANUAL_TRANSITIONS.includes(to))
      throw err(Object.prototype.hasOwnProperty.call(TRANSITIONS, to) ? 409 : 422,
        'advance only allows: ' + MANUAL_TRANSITIONS.join(', ') + '.');
    return tx(this.db, () => {
      const row = this.getJobRow(jobId);
      if (!row) throw err(404, 'Job not found: ' + jobId);
      if (row.status === to) return this.jobView(row); // retry-safe: already there
      this.transition(row, to, actor);
      if (to === 'DISPATCHED') {
        const tech = row.technician_id
          ? this.db.prepare('SELECT name FROM technicians WHERE id=?').get(row.technician_id) : null;
        this.queueNotification(row, 'on-the-way',
          `Your technician ${tech ? tech.name : ''} is on the way for ${row.id}.`);
      }
      return this.jobView(row);
    });
  }

  completeAndInvoice(jobId, work, actor) {
    if (!work || typeof work !== 'object' || Array.isArray(work)) throw err(422, 'work must be a JSON object.');
    return tx(this.db, () => {
      const row = this.getJobRow(jobId);
      if (!row) throw err(404, 'Job not found: ' + jobId);
      const discountPct = Number(work.discountPct || 0);
      if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 50) throw err(422, 'discountPct must be 0-50.');
      const laborHours = work.laborHours != null ? Number(work.laborHours) : 1;
      if (!Number.isFinite(laborHours) || laborHours < 0 || laborHours > 100) throw err(422, 'laborHours must be 0-100.');
      if (work.parts != null && !Array.isArray(work.parts)) throw err(422, 'parts must be an array.');
      if ((work.parts || []).length > 100) throw err(422, 'parts is limited to 100 items.');
      (work.parts || []).forEach((p, i) => {
        if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 200
            || !Number.isFinite(Number(p.qty)) || Number(p.qty) <= 0 || Number(p.qty) > 10000
            || !Number.isFinite(Number(p.unitPrice)) || Number(p.unitPrice) < 0 || Number(p.unitPrice) > 1e6)
          throw err(422, `parts[${i}] is invalid.`);
      });
      const canonParts = ps => JSON.stringify((ps || []).map(p =>
        ({ name: p.name.trim(), qty: Number(p.qty), unitPrice: Number(p.unitPrice) })));
      const existingInv = this.db.prepare('SELECT * FROM invoices WHERE job_id=?').get(jobId);
      if (existingInv) {
        // Same completion payload retried -> same invoice. A DIFFERENT
        // payload is a conflict, never a silent ignore: the caller must
        // not believe their corrected hours/parts were invoiced.
        if (existingInv.labor_hours !== laborHours || existingInv.discount_pct !== discountPct
            || canonParts(JSON.parse(existingInv.parts_json)) !== canonParts(work.parts))
          throw err(409, `Job already invoiced as ${existingInv.number} with different work details.`);
        this.audit('duplicate', `Completion retried for ${jobId}. Existing ${existingInv.number} returned.`, jobId, actor);
        return { duplicate: true, job: this.jobView(row), invoice: this.invoiceView(existingInv) };
      }
      if (row.status !== 'COMPLETED')
        throw err(409, `Invoice blocked: job must be COMPLETED first (now ${row.status}).`);
      const totals = priceJob(row.service, laborHours, work.parts || [], discountPct, this.cfg.taxRate);
      if (!Number.isFinite(totals.total) || totals.total < 0) throw err(422, 'Invoice total is not a valid amount.');
      const needsApproval = totals.total >= this.cfg.approvalThreshold || discountPct > 15;
      const number = 'INV-' + sha256(row.idempotency_key).slice(0, 16).toUpperCase();
      this.db.prepare(`INSERT INTO invoices(number,job_id,customer,email,service,labor_hours,parts_json,
        discount_pct,totals_json,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        number, jobId, row.customer, row.email, row.service, laborHours,
        JSON.stringify(work.parts || []), discountPct, JSON.stringify(totals),
        needsApproval ? 'PENDING_APPROVAL' : 'SENT', nowIso());
      this.transition(row, 'INVOICED', actor);
      if (needsApproval)
        this.audit('approval', `${number} total $${totals.total.toFixed(2)} needs human approval before sending.`, jobId, actor);
      else
        this.queueNotification(row, 'invoice', `Invoice ${number} for ${jobId}: $${totals.total.toFixed(2)}.`);
      const inv = this.db.prepare('SELECT * FROM invoices WHERE number=?').get(number);
      return { duplicate: false, needsApproval, job: this.jobView(row), invoice: this.invoiceView(inv) };
    });
  }

  approveInvoice(jobId, actor) {
    return tx(this.db, () => {
      const row = this.getJobRow(jobId);
      const inv = row && this.db.prepare('SELECT * FROM invoices WHERE job_id=?').get(jobId);
      if (inv && (inv.status === 'SENT' || inv.status === 'PAID'))
        return this.invoiceView(inv); // retry-safe: already approved
      if (!inv || inv.status !== 'PENDING_APPROVAL') throw err(409, 'No pending-approval invoice for ' + jobId);
      this.db.prepare("UPDATE invoices SET status='SENT' WHERE number=?").run(inv.number);
      this.audit('approval', `${inv.number} approved by human. Sending.`, jobId, actor);
      const totals = JSON.parse(inv.totals_json);
      this.queueNotification(row, 'invoice', `Invoice ${inv.number} for ${jobId}: $${totals.total.toFixed(2)}.`);
      return this.invoiceView(this.db.prepare('SELECT * FROM invoices WHERE number=?').get(inv.number));
    });
  }

  markPaid(jobId, actor) {
    return tx(this.db, () => {
      const row = this.getJobRow(jobId);
      if (!row) throw err(404, 'Job not found: ' + jobId);
      if (row.status === 'PAID') return this.jobView(row); // retry-safe
      const inv = this.db.prepare('SELECT status FROM invoices WHERE job_id=?').get(jobId);
      if (inv && inv.status === 'PENDING_APPROVAL')
        throw err(409, 'Invoice is pending human approval and cannot be marked paid yet.');
      this.transition(row, 'PAID', actor);
      this.db.prepare("UPDATE invoices SET status='PAID' WHERE job_id=?").run(jobId);
      this.queueNotification(row, 'review-request',
        `Thanks ${row.customer}! Payment received for ${jobId}. Please leave us a review.`);
      return this.jobView(row);
    });
  }

  /* Outbox worker: claim due notifications in batches, deliver per item so
     one bad address never blocks the batch, exponential backoff with
     jitter, then DLQ. Safe to run on an interval; rows are the queue. */
  async flushOutbox(limit) {
    // Clamp: a caller asking for a huge batch must not turn into a provider
    // request storm. Batch size is an operator setting, not client input.
    const cap = Math.max(1, Math.min(100,
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : (this.cfg.batchSize || 5)));
    // Reclaim claims abandoned by a crashed worker, then atomically claim
    // each row so overlapping flushes (interval + manual, or two processes)
    // can never send the same notification twice.
    this.db.prepare("UPDATE notifications SET status='QUEUED', claimed_at=NULL WHERE status='SENDING' AND claimed_at<?")
      .run(Date.now() - 5 * 60 * 1000);
    const due = this.db.prepare(`SELECT * FROM notifications
      WHERE status='QUEUED' AND next_attempt_at<=? ORDER BY next_attempt_at, created_at, id LIMIT ?`)
      .all(Date.now(), cap);
    const claimed = [];
    for (const n of due) {
      const claim = this.db.prepare(
        "UPDATE notifications SET status='SENDING', claimed_at=? WHERE id=? AND status='QUEUED'")
        .run(Date.now(), n.id);
      if (claim.changes) claimed.push(n); // else another flusher owns it
    }
    const results = new Array(claimed.length);
    let providerThrottled = false;
    const deliver = async (n, idx) => {
      if (providerThrottled) {
        // Provider said 429: stop hammering it. Release the claim untouched
        // (no attempt burned) for a later flush.
        this.db.prepare("UPDATE notifications SET status='QUEUED', claimed_at=NULL WHERE id=? AND status='SENDING'")
          .run(n.id);
        results[idx] = { id: n.id, delivered: false, deferred: true };
        return;
      }
      const attempt = n.attempts + 1;
      let ok = false, error = null, status = null, retryAfterMs = null;
      try {
        ok = (await this.sender({ to: n.recipient, kind: n.kind, body: n.body, jobId: n.job_id,
          notificationId: n.id, idempotencyKey: n.id })) !== false;
      } catch (e) { error = e.message; status = e.status || null; retryAfterMs = e.retryAfterMs || null; }
      if (ok) {
        this.db.prepare("UPDATE notifications SET status='SENT', claimed_at=NULL, attempts=?, sent_at=?, last_error=NULL WHERE id=?")
          .run(attempt, nowIso(), n.id);
        this.audit('sent', `${n.kind} for ${n.job_id} delivered on attempt ${attempt}.`, n.job_id);
        results[idx] = { id: n.id, delivered: true };
      } else if (status === 429) {
        // Provider rate limit is not this notification's fault: do not burn
        // a retry attempt toward the DLQ, honor Retry-After, and stop the
        // rest of this batch from piling onto a throttled provider.
        providerThrottled = true;
        const delay = Math.min(15 * 60 * 1000,
          Math.max(retryAfterMs || 0, backoffDelayMs(attempt, 5000, 120000, n.id)));
        this.db.prepare("UPDATE notifications SET status='QUEUED', claimed_at=NULL, next_attempt_at=?, last_error=? WHERE id=?")
          .run(Date.now() + delay, error || 'provider rate limited', n.id);
        this.audit('retry', `${n.kind} for ${n.job_id} deferred: provider 429. Retry in ${delay} ms.`, n.job_id);
        results[idx] = { id: n.id, delivered: false, throttled: true, retryInMs: delay };
      } else if (attempt >= this.cfg.maxRetries) {
        this.db.prepare("UPDATE notifications SET status='FAILED_DLQ', claimed_at=NULL, attempts=?, last_error=? WHERE id=?")
          .run(attempt, error || 'provider error', n.id);
        this.audit('dlq', `${n.kind} for ${n.job_id} parked in DLQ after ${attempt} attempts.`, n.job_id);
        results[idx] = { id: n.id, delivered: false, dlq: true };
      } else {
        const delay = Math.min(15 * 60 * 1000,
          Math.max(retryAfterMs || 0, backoffDelayMs(attempt, 500, 8000, n.id)));
        this.db.prepare("UPDATE notifications SET status='QUEUED', claimed_at=NULL, attempts=?, next_attempt_at=?, last_error=? WHERE id=?")
          .run(attempt, Date.now() + delay, error || 'provider error', n.id);
        this.audit('retry', `${n.kind} for ${n.job_id} failed (attempt ${attempt}). Backoff ${delay} ms.`, n.job_id);
        results[idx] = { id: n.id, delivered: false, retryInMs: delay };
      }
    };
    // Bounded parallelism: sequential delivery capped throughput at
    // batchSize per worker interval and one slow provider call stalled the
    // whole batch; unbounded parallelism would storm the provider.
    const concurrency = Math.max(1, Math.min(20, this.cfg.providerConcurrency || 3));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, claimed.length) }, async () => {
      while (next < claimed.length) { const i = next++; await deliver(claimed[i], i); }
    }));
    return results;
  }
  replayDlq(actor, limit) {
    // Cap each replay: requeueing an unbounded DLQ at once is a self-inflicted
    // provider request storm. Oldest first; call again for the next slice.
    const cap = Math.max(1, Math.min(100,
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : (this.cfg.batchSize || 5)));
    const info = this.db.prepare(
      `UPDATE notifications SET status='QUEUED', attempts=0, next_attempt_at=0, claimed_at=NULL
       WHERE id IN (SELECT id FROM notifications WHERE status='FAILED_DLQ' ORDER BY created_at, id LIMIT ?)`).run(cap);
    this.audit('replay', `Replayed ${info.changes} DLQ notification(s).`, null, actor);
    return info.changes;
  }
  stats() {
    const q = s => this.db.prepare(s).get().c;
    return {
      jobs: q('SELECT COUNT(*) c FROM jobs'),
      openJobs: q("SELECT COUNT(*) c FROM jobs WHERE status NOT IN ('PAID','CANCELLED')"),
      invoices: q('SELECT COUNT(*) c FROM invoices'),
      queued: q("SELECT COUNT(*) c FROM notifications WHERE status='QUEUED'"),
      dlq: q("SELECT COUNT(*) c FROM notifications WHERE status='FAILED_DLQ'"),
      pendingApproval: q("SELECT COUNT(*) c FROM invoices WHERE status='PENDING_APPROVAL'"),
    };
  }
}
module.exports = { Service, err };
