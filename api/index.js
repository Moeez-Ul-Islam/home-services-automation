'use strict';
/* Vercel serverless entry point. The same zero-dependency HTTP app that
   runs as a long-lived server on Render/Docker is wrapped as a function:
   vercel.json rewrites /api/*, /health, /ready and /demo.html here, while
   the frontend in public/ is served as static files by Vercel's CDN.

   Serverless realities (documented in PRODUCTION.md):
   - SQLite lives in /tmp: warm instances reuse it, cold starts and
     redeploys start from an empty database (admin re-bootstraps from env).
     Concurrent instances do NOT share data. This is a free demo/pilot
     deployment, not durable production storage.
   - No interval worker: mutations auto-flush one outbox batch in-request
     (cfg.autoFlush) and Vercel Cron calls /api/cron/flush daily on Hobby.
   - Rate-limit buckets are per instance. */
const { loadConfig } = require('../server/config');
const { openDb } = require('../server/db');
const { Service } = require('../server/service');
const { makeSender } = require('../server/sender');
const { createApp } = require('../server/app');

function log(level, msg, meta) {
  console.log(JSON.stringify({ level, msg, ...(meta || {}), at: new Date().toISOString() }));
}

let app = null;
let initError = null;
function getApp() {
  if (app) return app;
  if (initError) throw initError;
  try {
    const cfg = loadConfig();
    const db = openDb(cfg.dbPath);
    const service = new Service(db, cfg, makeSender(cfg, log));
    app = createApp({ db, cfg, service, log });
    log('info', 'serverless_init', { deliveryMode: cfg.deliveryMode, storageMode: cfg.storageMode });
    return app;
  } catch (e) {
    // Fail closed: misconfiguration (weak/missing secrets) must never run
    // insecurely. Cache the error so every request reports the same 500.
    initError = e;
    log('error', 'serverless_init_failed', { error: e.message });
    throw e;
  }
}

function handler(req, res) {
  try {
    getApp().emit('request', req, res);
  } catch (_) {
    res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Server is not configured correctly.' }));
  }
}
// Test hook: drop the cached app so a test can boot with fresh env/DB.
handler.resetForTest = () => { app = null; initError = null; };
module.exports = handler;
