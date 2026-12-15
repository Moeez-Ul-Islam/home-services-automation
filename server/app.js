'use strict';
/* HTTP API. Zero dependencies: node:http only, so the image stays small and
   there is no supply chain to audit beyond Node itself.
   Routes:
     GET  /health /ready                     public
     POST /api/leads                         webhook API key + Idempotency-Key
     POST /api/auth/login                    public, strict rate limit
     POST /api/auth/logout                   bearer
     GET  /api/me                            bearer
     POST /api/users                         admin
     GET  /api/jobs, GET /api/jobs/:id       bearer (technician: own jobs only)
     POST /api/jobs/:id/advance              admin/dispatcher/technician(own)
     POST /api/jobs/:id/complete-invoice     admin/dispatcher/technician(own)
     POST /api/jobs/:id/approve-invoice      admin/dispatcher
     POST /api/jobs/:id/mark-paid            admin/dispatcher
     POST /api/outbox/flush, /api/outbox/replay-dlq   admin/dispatcher
     GET  /api/stats, GET /api/audit         admin/dispatcher/viewer
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashPassword, verifyPassword, signToken, verifyToken, safeEqual } = require('./auth');
const { err } = require('./service');
const { CATALOG, priceJob } = require('../engine.js');
const DUMMY_HASH = hashPassword('dummy-password-for-timing');

function createApp({ db, cfg, service, log }) {
  log = log || ((level, msg, meta) => console.log(JSON.stringify({ level, msg, ...meta, at: new Date().toISOString() })));

  // First-boot admin bootstrap (idempotent). Deterministic id: on ephemeral
  // serverless storage every cold instance recreates this admin, and a random
  // id would make login tokens unverifiable on the next instance.
  const bootstrapAdmin = { id: 'usr-admin-' + crypto.createHash('sha256')
    .update(cfg.adminEmail).digest('hex').slice(0, 24), email: cfg.adminEmail };
  if (!db.prepare('SELECT id FROM users WHERE email=?').get(cfg.adminEmail)) {
    db.prepare('INSERT INTO users(id,email,password_hash,role,technician_id,created_at) VALUES (?,?,?,?,NULL,?)')
      .run(bootstrapAdmin.id, cfg.adminEmail, hashPassword(cfg.adminPassword), 'admin', new Date().toISOString());
    log('info', 'admin_bootstrapped', { email: cfg.adminEmail });
  }

  /* Token-bucket rate limiter. A fixed window lets a client fire the full
     limit at the end of one window and again at the start of the next
     (2x burst in milliseconds); tokens refill smoothly instead. Every 429
     carries Retry-After so well-behaved clients back off instead of
     retrying blindly into a thundering herd. Bucket memory is bounded by
     evicting the oldest buckets, never by clearing all of them (a clear
     would reset every limit at once, exactly what a flood wants). */
  const buckets = new Map();
  const MAX_BUCKETS = 10000;
  function rateCheck(key, limit, windowMs, consume) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) {
      if (buckets.size >= MAX_BUCKETS) {
        for (const [k, v] of buckets) if (now - v.last > windowMs) buckets.delete(k);
        while (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value);
      }
      b = { tokens: limit, last: now };
      buckets.set(key, b);
    } else { buckets.delete(key); buckets.set(key, b); } // LRU touch
    b.tokens = Math.min(limit, b.tokens + (now - b.last) * limit / windowMs);
    b.last = now;
    const allowed = b.tokens >= 1;
    if (allowed && consume !== false) b.tokens -= 1;
    return { allowed, limit, remaining: Math.max(0, Math.floor(b.tokens)),
      retryAfterMs: allowed ? 0 : Math.ceil((1 - b.tokens) * windowMs / limit) };
  }
  function tooMany(message, info) {
    const e = err(429, message);
    e.retryAfterSec = Math.max(1, Math.ceil(info.retryAfterMs / 1000));
    e.rateLimit = { limit: info.limit, remaining: 0, resetSec: e.retryAfterSec };
    return e;
  }
  function rateLimit(key, limit, windowMs, message) {
    const info = rateCheck(key, limit, windowMs, true);
    if (!info.allowed) throw tooMany(message || 'Too many requests.', info);
    return info;
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', c => { size += c.length; if (size > 65536) { reject(err(413, 'Body too large.')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch (_) { reject(err(400, 'Invalid JSON body.')); }
      });
      req.on('error', reject);
    });
  }
  /* JSON null/array/string bodies are client errors (422), never a 500
     from reading .password/.to off a non-object. */
  async function readBodyObject(req) {
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw err(422, 'Request body must be a JSON object.');
    return body;
  }
  function authUser(req) {
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    return m ? verifyToken(cfg.sessionSecret, m[1], db, bootstrapAdmin) : null;
  }
  function requireRole(user, roles) {
    if (!user) throw err(401, 'Authentication required.');
    if (!roles.includes(user.role)) throw err(403, 'Insufficient role.');
  }
  /* Serverless has no interval worker and the instance may freeze right
     after the response, so on Vercel (cfg.autoFlush) each mutation flushes
     one outbox batch before responding. Claiming/backoff/DLQ rules are the
     same flushOutbox the interval worker uses; a flush failure never fails
     the already-committed mutation. */
  async function maybeFlush() {
    if (!cfg.autoFlush) return;
    try { await service.flushOutbox(cfg.batchSize); }
    catch (e) { log('error', 'auto_flush_failed', { error: e.message }); }
  }
  function assertJobAccess(user, jobRow) {
    if (user.role === 'technician' && jobRow.technician_id !== user.technicianId)
      throw err(403, 'Technicians can only access their own jobs.');
  }

  let inFlight = 0;
  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    if (cfg.prod) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const origin = req.headers.origin;
    if (origin && cfg.corsOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, X-Api-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    // Only trust X-Forwarded-For behind a known proxy, and only if it looks
    // like an IP: an arbitrary header value would let a client mint unlimited
    // fresh rate-limit buckets (and unbounded bucket keys).
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = (cfg.trustProxy && /^[0-9a-fA-F:.]{2,64}$/.test(xff) && /[.:]/.test(xff))
      ? xff.replace(/^::ffff:/, '') : String(req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    let counted = false;
    res.on('close', () => { if (counted) { counted = false; inFlight--; } });
    try {
      // Health/readiness get their own generous buckets: a load balancer
      // must never be 429'd into killing a healthy instance.
      if (p === '/health') rateLimit('health:' + ip, 600, 60000);
      else if (p === '/ready') rateLimit('ready:' + ip, 120, 60000);
      else {
        // Concurrency cap: rate limits bound requests per minute, not how
        // many slow requests can pile up at once.
        if (inFlight >= (cfg.maxConcurrentRequests || 100)) {
          const e = err(503, 'Server busy. Retry shortly.'); e.retryAfterSec = 1; throw e;
        }
        inFlight++; counted = true;
        rateLimit('ip:' + ip, 300, 60000);
      }

      if (req.method === 'GET' && p === '/health')
        return sendJson(res, 200, { ok: true, deliveryMode: cfg.deliveryMode,
          storageMode: cfg.storageMode || 'persistent', serverless: Boolean(cfg.serverless) });
      /* Vercel Cron (Hobby: once a day) flushes anything the in-request
         auto-flush missed. Vercel sends Authorization: Bearer $CRON_SECRET.
         Without a configured secret the endpoint stays closed. */
      if (req.method === 'GET' && p === '/api/cron/flush') {
        rateLimit('cron:' + ip, 12, 60000);
        if (!cfg.cronSecret) throw err(503, 'Cron flush is not configured.');
        if (!safeEqual(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), cfg.cronSecret))
          throw err(401, 'Invalid cron secret.');
        return sendJson(res, 200, { results: await service.flushOutbox(cfg.batchSize) });
      }
      if (req.method === 'GET' && p === '/ready') {
        db.prepare('SELECT 1').get();
        return sendJson(res, 200, { ready: true });
      }
      const staticFiles = {
        '/': ['public/index.html', 'text/html; charset=utf-8'],
        '/index.html': ['public/index.html', 'text/html; charset=utf-8'],
        '/app.css': ['public/app.css', 'text/css; charset=utf-8'],
        '/app.js': ['public/app.js', 'text/javascript; charset=utf-8'],
        '/favicon.svg': ['public/favicon.svg', 'image/svg+xml'],
        '/demo.html': ['index.html', 'text/html; charset=utf-8'],
        '/engine.js': ['engine.js', 'text/javascript; charset=utf-8'],
      };
      if (req.method === 'GET' && staticFiles[p]) {
        const [file, type] = staticFiles[p];
        const full = path.join(__dirname, '..', file);
        if (fs.existsSync(full)) {
          // Versioned assets (?v= in index.html) may cache hard; HTML must
          // revalidate so a new deploy is picked up immediately.
          const cache = type.startsWith('text/html')
            ? 'no-cache' : 'public, max-age=31536000, immutable';
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
          return res.end(fs.readFileSync(full));
        }
      }
      if (req.method === 'GET' && p === '/api/public/services') {
        return sendJson(res, 200, { services: Object.entries(CATALOG).map(([id, c]) => ({
          id, label: c.label, slaHours: c.slaHours,
          startingPrice: priceJob(id, 1, [], 0, cfg.taxRate).total,
        })) });
      }
      if (req.method === 'POST' && p === '/api/public/leads') {
        const body = await readBodyObject(req);
        if (body.website) throw err(422, 'Invalid submission.');
        delete body.website;
        let replay = null;
        try { replay = service.peekLead(body, req.headers['idempotency-key'], 'web'); }
        catch (e) {
          rateLimit('public-leads:' + ip, 10, 60000, 'Too many booking requests.');
          throw e;
        }
        const publicView = result => ({
          duplicate: result.duplicate, statusCode: result.statusCode,
          job: result.job ? { id: result.job.id, status: result.job.status, service: result.job.service,
            technician: result.job.technician || null, estimate: result.job.estimate || null } : null,
        });
        if (replay) {
          rateLimit('public-leads-replay:' + ip, 60, 60000, 'Too many booking requests.');
          return sendJson(res, replay.statusCode, publicView(replay));
        }
        rateLimit('public-leads:' + ip, 10, 60000, 'Too many booking requests.');
        rateLimit('public-leads:global', 300, 60000, 'Too many booking requests.');
        const contact = String(body.email || '').trim().toLowerCase().slice(0, 254)
          + '|' + String(body.phone || '').replace(/\D/g, '').slice(0, 15);
        rateLimit('public-leads-contact:' + contact, 5, 60000, 'Too many booking requests for this contact.');
        const result = service.submitLead(body, req.headers['idempotency-key'], 'web');
        await maybeFlush();
        return sendJson(res, result.statusCode, publicView(result));
      }

      if (req.method === 'POST' && p === '/api/leads') {
        if (!safeEqual(req.headers['x-api-key'], cfg.webhookApiKey)) {
          rateLimit('leads-auth:' + ip, 30, 60000, 'Too many lead submissions.');
          throw err(401, 'Invalid API key.');
        }
        const body = await readBody(req);
        let replay = null;
        try { replay = service.peekLead(body, req.headers['idempotency-key'], 'webhook'); }
        catch (e) {
          // Invalid/conflicting submissions still burn creation budget, so
          // junk floods hit 429 instead of free validation work forever.
          rateLimit('leads:' + ip, 60, 60000, 'Too many lead submissions.');
          throw e;
        }
        if (replay) {
          // Idempotent retry: cheap, and exactly what clients must do after
          // a timeout. Separate generous bucket, no creation budget burned.
          rateLimit('leads-replay:' + ip, 300, 60000, 'Too many lead submissions.');
          rateLimit('leads-replay:global', 1200, 60000, 'Too many lead submissions.');
          return sendJson(res, replay.statusCode, replay);
        }
        rateLimit('leads:' + ip, 60, 60000, 'Too many lead submissions.');
        rateLimit('leads:global', 600, 60000, 'Too many lead submissions.');
        const contact = String((body && body.email) || '').trim().toLowerCase().slice(0, 254)
          + '|' + String((body && body.phone) || '').replace(/\D/g, '').slice(0, 15);
        rateLimit('leads-contact:' + contact, 20, 60000, 'Too many lead submissions for this contact.');
        const result = service.submitLead(body, req.headers['idempotency-key'], 'webhook');
        await maybeFlush();
        return sendJson(res, result.statusCode, result);
      }

      if (req.method === 'POST' && p === '/api/auth/login') {
        const body = await readBodyObject(req);
        // Per-IP and per-account buckets: distributed IPs must not turn into
        // unlimited password guessing against one account.
        const loginEmail = String(body.email || '').trim().toLowerCase().slice(0, 254);
        const byIp = rateCheck('login:' + ip, 10, 60000, false);
        const byEmail = rateCheck('login-email:' + loginEmail, 20, 60000, false);
        if (!byIp.allowed) throw tooMany('Too many login attempts.', byIp);
        if (!byEmail.allowed) throw tooMany('Too many login attempts.', byEmail);
        rateCheck('login:' + ip, 10, 60000, true);
        rateCheck('login-email:' + loginEmail, 20, 60000, true);
        const pw = typeof body.password === 'string' ? body.password : '';
        if (pw.length > 128) throw err(422, 'Password is too long.');
        const user = db.prepare('SELECT * FROM users WHERE email=?').get(String(body.email || '').toLowerCase().slice(0, 254));
        // Verify against a dummy hash when the user does not exist so login
        // timing does not reveal which emails have accounts.
        const hash = user ? user.password_hash : DUMMY_HASH;
        if (!verifyPassword(pw, hash) || !user)
          throw err(401, 'Invalid email or password.');
        return sendJson(res, 200, { token: signToken(cfg.sessionSecret, user),
          user: { email: user.email, role: user.role, technicianId: user.technician_id } });
      }

      const user = authUser(req);
      if (req.method === 'POST' && p === '/api/auth/logout') {
        requireRole(user, ['admin', 'dispatcher', 'technician', 'viewer']);
        db.prepare('INSERT OR IGNORE INTO revoked_tokens(jti,exp) VALUES (?,?)').run(user.jti, user.exp);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && p === '/api/me') {
        requireRole(user, ['admin', 'dispatcher', 'technician', 'viewer']);
        return sendJson(res, 200, { email: user.email, role: user.role, technicianId: user.technicianId });
      }
      if (req.method === 'POST' && p === '/api/users') {
        requireRole(user, ['admin']);
        const body = await readBodyObject(req);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw err(422, 'Valid email required.');
        if (typeof body.password !== 'string' || body.password.length < 12 || body.password.length > 128)
          throw err(422, 'Password must be 12-128 characters.');
        if (!['admin', 'dispatcher', 'technician', 'viewer'].includes(body.role)) throw err(422, 'Invalid role.');
        if (body.role === 'technician' && !db.prepare('SELECT id FROM technicians WHERE id=?').get(body.technicianId || ''))
          throw err(422, 'technicianId must reference an existing technician.');
        try {
          db.prepare('INSERT INTO users(id,email,password_hash,role,technician_id,created_at) VALUES (?,?,?,?,?,?)')
            .run('usr-' + crypto.randomUUID(), email, hashPassword(body.password), body.role,
                 body.role === 'technician' ? body.technicianId : null, new Date().toISOString());
        } catch (e) { if (/UNIQUE/.test(e.message)) throw err(409, 'User already exists.'); throw e; }
        return sendJson(res, 201, { email, role: body.role });
      }
      /* One request for the whole dashboard. Firing /api/stats and /api/jobs
         in parallel can land on two different ephemeral serverless instances
         with two different empty databases, so the dashboard showed 0 jobs
         and "Authentication required" even though the booking had just
         succeeded. Stats and jobs must come from the same instance. */
      if (req.method === 'GET' && p === '/api/dashboard') {
        requireRole(user, ['admin', 'dispatcher', 'technician']);
        const rows = user.role === 'technician'
          ? db.prepare('SELECT * FROM jobs WHERE technician_id=? ORDER BY created_at DESC LIMIT 200').all(user.technicianId)
          : db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200').all();
        return sendJson(res, 200, { stats: user.role === 'technician' ? null : service.stats(),
          jobs: rows.map(r => service.jobView(r)) });
      }
      if (req.method === 'GET' && p === '/api/jobs') {
        requireRole(user, ['admin', 'dispatcher', 'technician']);
        const rows = user.role === 'technician'
          ? db.prepare('SELECT * FROM jobs WHERE technician_id=? ORDER BY created_at DESC LIMIT 200').all(user.technicianId)
          : db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200').all();
        return sendJson(res, 200, { jobs: rows.map(r => service.jobView(r)) });
      }
      const jobMatch = /^\/api\/jobs\/([^/]+)(\/(advance|complete-invoice|approve-invoice|mark-paid))?$/.exec(p);
      if (jobMatch) {
        let jobId; try { jobId = decodeURIComponent(jobMatch[1]); } catch (_) { throw err(404, 'Job not found.'); }
        const action = jobMatch[3];
        if (req.method === 'GET' && !action) {
          requireRole(user, ['admin', 'dispatcher', 'technician']);
          const row = service.getJobRow(jobId);
          if (!row) throw err(404, 'Job not found.');
          assertJobAccess(user, row);
          return sendJson(res, 200, { job: service.jobView(row) });
        }
        if (req.method === 'POST' && action) {
          const body = await readBodyObject(req);
          const row = service.getJobRow(jobId);
          if (!row) throw err(404, 'Job not found.');
          if (action === 'advance' || action === 'complete-invoice') {
            requireRole(user, ['admin', 'dispatcher', 'technician']);
            assertJobAccess(user, row);
          } else requireRole(user, ['admin', 'dispatcher']);
          let result;
          if (action === 'advance') {
            if (!body.to) throw err(422, 'to is required.');
            result = { job: service.advance(jobId, body.to, user.email) };
          } else if (action === 'complete-invoice')
            result = service.completeAndInvoice(jobId, body, user.email);
          else if (action === 'approve-invoice')
            result = { invoice: service.approveInvoice(jobId, user.email) };
          else result = { job: service.markPaid(jobId, user.email) };
          await maybeFlush();
          return sendJson(res, 200, result);
        }
      }
      if (req.method === 'POST' && p === '/api/outbox/flush') {
        requireRole(user, ['admin', 'dispatcher']);
        rateLimit('flush:' + user.email, 12, 60000, 'Too many outbox flushes.');
        return sendJson(res, 200, { results: await service.flushOutbox(cfg.batchSize) });
      }
      if (req.method === 'POST' && p === '/api/outbox/replay-dlq') {
        requireRole(user, ['admin', 'dispatcher']);
        rateLimit('replay:' + user.email, 3, 60000, 'Too many DLQ replays.');
        const replayed = service.replayDlq(user.email, cfg.batchSize);
        return sendJson(res, 200, { replayed, remainingDlq: service.stats().dlq });
      }
      if (req.method === 'GET' && p === '/api/stats') {
        requireRole(user, ['admin', 'dispatcher', 'viewer']);
        return sendJson(res, 200, service.stats());
      }
      if (req.method === 'GET' && p === '/api/audit') {
        requireRole(user, ['admin', 'dispatcher']);
        return sendJson(res, 200, { events: db.prepare(
          'SELECT type,message,job_id AS jobId,actor,at FROM audit_events ORDER BY id DESC LIMIT 200').all() });
      }
      throw err(404, 'Not found.');
    } catch (e) {
      // A locked database under write contention is transient backpressure,
      // not a 500: tell the client when to retry.
      if (/SQLITE_BUSY|database is locked/i.test(e.message || '')) {
        e = err(503, 'Database busy. Retry shortly.'); e.retryAfterSec = 2;
      }
      const status = typeof e.code === 'number' ? e.code : 500;
      if (e.retryAfterSec) res.setHeader('Retry-After', String(e.retryAfterSec));
      if (e.rateLimit) {
        res.setHeader('X-RateLimit-Limit', String(e.rateLimit.limit));
        res.setHeader('X-RateLimit-Remaining', String(e.rateLimit.remaining));
        res.setHeader('X-RateLimit-Reset', String(e.rateLimit.resetSec));
      }
      if (status >= 500 && status !== 503) log('error', 'request_failed', { requestId, path: p, error: e.message });
      return sendJson(res, status, { error: status >= 500 && status !== 503 ? 'Internal server error.' : e.message,
        ...(e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}),
        ...(e.errors ? { errors: e.errors } : {}), requestId });
    }
  });
  server.headersTimeout = 15000; server.requestTimeout = 30000;
  return server;
}
module.exports = { createApp };
