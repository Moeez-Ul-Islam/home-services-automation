'use strict';
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { Service } = require('./service');
const { makeSender } = require('./sender');
const { createApp } = require('./app');

function log(level, msg, meta) {
  console.log(JSON.stringify({ level, msg, ...(meta || {}), at: new Date().toISOString() }));
}
function main() {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const service = new Service(db, cfg, makeSender(cfg, log));
  const server = createApp({ db, cfg, service, log });
  const worker = setInterval(() => {
    service.flushOutbox(cfg.batchSize).catch(e => log('error', 'outbox_flush_failed', { error: e.message }));
  }, cfg.workerIntervalMs);
  worker.unref();
  server.listen(cfg.port, cfg.host, () =>
    log('info', 'listening', { port: cfg.port, deliveryMode: cfg.deliveryMode, prod: cfg.prod }));
  const shutdown = signal => {
    log('info', 'shutdown', { signal });
    clearInterval(worker);
    server.close(() => { try { db.close(); } catch (_) {} process.exit(0); });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
if (require.main === module) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
module.exports = { main };
