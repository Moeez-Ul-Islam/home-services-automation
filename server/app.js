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
const DUMMY_HASH = hashPassword('dummy-password-for-timing');

function createApp({ db, cfg, service, log }) {
  log = log || ((level, msg, meta) => console.log(JSON.stringify({ level, msg, ...meta, at: new Date().toISOString() })));

  // First-boot admin bootstrap (idempotent).
  if (!db.prepare('SELECT id FROM users WHERE email=?').get(cfg.adminEmail)) {
    db.prepare('INSERT INTO users(id,email,password_hash,role,technician_id,created_at) VALUES (?,?,?,?,NULL,?)')
      .run('usr-' + crypto.randomUUID(), cfg.adminEmail, hashPassword(cfg.adminPassword), 'admin', new Date().toISOString());
    log('info', 'admin_bootstrapped', { email: cfg.adminEmail });
  }

  const buckets = new Map();
  function rateLimit(key, limit, windowMs) {
    const now = Date.now();
    const b = buckets.get(key) || { count: 0, reset: now + windowMs };
    if (now > b.reset) { b.count = 0; b.reset = now + windowMs; }
    b.count++; buckets.set(key, b);
    if (buckets.size > 10000) { // bound memory under IP-spoof floods
      for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
      if (buckets.size > 20000) buckets.clear();
    }
    return b.count <= limit;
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
    return m ? verifyToken(cfg.sessionSecret, m[1], db) : null;
  }
  function requireRole(user, roles) {
    if (!user) throw err(401, 'Authentication required.');
    if (!roles.includes(user.role)) throw err(403, 'Insufficient role.');
  }
  function assertJobAccess(user, jobRow) {
    if (user.role === 'technician' && jobRow.technician_id !== user.technicianId)
      throw err(403, 'Technicians can only access their own jobs.');
  }

  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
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
    const ip = cfg.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress
                              : req.socket.remoteAddress;
    try {
      if (!rateLimit('ip:' + ip, 300, 60000)) throw err(429, 'Too many requests.');

      if (req.method === 'GET' && p === '/health')
        return sendJson(res, 200, { ok: true, deliveryMode: cfg.deliveryMode });
      if (req.method === 'GET' && p === '/ready') {
        db.prepare('SELECT 1').get();
        return sendJson(res, 200, { ready: true });
      }
      if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/engine.js')) {
        const file = p === '/engine.js' ? 'engine.js' : 'index.html';
        const full = path.join(__dirname, '..', file);
        if (fs.existsSync(full)) {
          res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
          return res.end(fs.readFileSync(full));
        }
      }

      if (req.method === 'POST' && p === '/api/leads') {
        if (!rateLimit('leads:' + ip, 60, 60000)) throw err(429, 'Too many lead submissions.');
        if (!safeEqual(req.headers['x-api-key'], cfg.webhookApiKey)) throw err(401, 'Invalid API key.');
        const body = await readBody(req);
        const result = service.submitLead(body, req.headers['idempotency-key'], 'webhook');
        return sendJson(res, result.statusCode, result);
      }

      if (req.method === 'POST' && p === '/api/auth/login') {
        if (!rateLimit('login:' + ip, 10, 60000)) throw err(429, 'Too many login attempts.');
        const body = await readBodyObject(req);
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
          if (action === 'advance') {
            if (!body.to) throw err(422, 'to is required.');
            return sendJson(res, 200, { job: service.advance(jobId, body.to, user.email) });
          }
          if (action === 'complete-invoice')
            return sendJson(res, 200, service.completeAndInvoice(jobId, body, user.email));
          if (action === 'approve-invoice')
            return sendJson(res, 200, { invoice: service.approveInvoice(jobId, user.email) });
          if (action === 'mark-paid')
            return sendJson(res, 200, { job: service.markPaid(jobId, user.email) });
        }
      }
      if (req.method === 'POST' && p === '/api/outbox/flush') {
        requireRole(user, ['admin', 'dispatcher']);
        return sendJson(res, 200, { results: await service.flushOutbox(cfg.batchSize) });
      }
      if (req.method === 'POST' && p === '/api/outbox/replay-dlq') {
        requireRole(user, ['admin', 'dispatcher']);
        return sendJson(res, 200, { replayed: service.replayDlq(user.email) });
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
      const status = typeof e.code === 'number' ? e.code : 500;
      if (status >= 500) log('error', 'request_failed', { requestId, path: p, error: e.message });
      return sendJson(res, status, { error: status >= 500 ? 'Internal server error.' : e.message,
        ...(e.errors ? { errors: e.errors } : {}), requestId });
    }
  });
  server.headersTimeout = 15000; server.requestTimeout = 30000;
  return server;
}
module.exports = { createApp };
