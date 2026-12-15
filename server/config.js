'use strict';
/* Fail-closed configuration. In production the server refuses to start
   with weak or missing secrets instead of running insecurely. */
function loadConfig(env) {
  env = env || process.env;
  const prod = env.NODE_ENV === 'production';
  /* Vercel serverless: the filesystem is read-only except /tmp, instances
     are ephemeral and there is no long-running worker process. Default the
     SQLite file to /tmp there (data resets on cold start / redeploy; see
     PRODUCTION.md), trust the platform proxy for client IPs, and flush the
     outbox inside requests instead of on an interval. */
  const serverless = env.VERCEL === '1' || Boolean(env.VERCEL_ENV);
  const cfg = {
    prod,
    serverless,
    port: Number(env.PORT || 8080),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || (serverless ? '/tmp/home-services.db' : './data/home-services.db'),
    cronSecret: env.CRON_SECRET || '',
    autoFlush: env.AUTO_FLUSH != null ? env.AUTO_FLUSH === 'true' : serverless,
    sessionSecret: env.SESSION_SECRET || '',
    webhookApiKey: env.WEBHOOK_API_KEY || '',
    adminEmail: (env.ADMIN_EMAIL || '').toLowerCase(),
    adminPassword: env.ADMIN_PASSWORD || '',
    corsOrigins: (env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean),
    taxRate: env.TAX_RATE != null ? Number(env.TAX_RATE) : 0.05,
    approvalThreshold: Number(env.APPROVAL_THRESHOLD || 500),
    batchSize: Number(env.BATCH_SIZE || 5),
    maxRetries: Number(env.MAX_RETRIES || 3),
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS || 15000),
    resendApiKey: env.RESEND_API_KEY || '',
    emailFrom: env.EMAIL_FROM || '',
    requireRealDelivery: env.REQUIRE_REAL_DELIVERY === 'true',
    trustProxy: env.TRUST_PROXY != null ? env.TRUST_PROXY === 'true' : serverless,
    maxOpenJobsPerTech: Number(env.MAX_OPEN_JOBS_PER_TECH || 10),
    providerConcurrency: Number(env.PROVIDER_CONCURRENCY || 3),
    maxQueuedNotifications: Number(env.MAX_QUEUED_NOTIFICATIONS || 10000),
    maxConcurrentRequests: Number(env.MAX_CONCURRENT_REQUESTS || 100),
  };
  const problems = [];
  if (prod) {
    if (cfg.sessionSecret.length < 32) problems.push('SESSION_SECRET must be at least 32 characters in production.');
    if (cfg.webhookApiKey.length < 24) problems.push('WEBHOOK_API_KEY must be at least 24 characters in production.');
    if (!cfg.adminEmail || cfg.adminPassword.length < 12) problems.push('ADMIN_EMAIL and ADMIN_PASSWORD (min 12 chars) are required in production for first-boot admin bootstrap.');
    if (cfg.requireRealDelivery && !(cfg.resendApiKey && cfg.emailFrom)) problems.push('REQUIRE_REAL_DELIVERY=true but RESEND_API_KEY / EMAIL_FROM are missing.');
  } else {
    if (!cfg.sessionSecret) cfg.sessionSecret = 'dev-only-secret-change-me-0123456789';
    if (!cfg.webhookApiKey) cfg.webhookApiKey = 'dev-webhook-key';
    if (!cfg.adminEmail) { cfg.adminEmail = 'admin@example.com'; cfg.adminPassword = cfg.adminPassword || 'admin-password-123'; }
  }
  if (!(cfg.taxRate >= 0 && cfg.taxRate <= 0.5)) problems.push('TAX_RATE must be between 0 and 0.5.');
  if (!(cfg.approvalThreshold > 0 && cfg.approvalThreshold <= 1e7)) problems.push('APPROVAL_THRESHOLD must be a positive number.');
  if (!(Number.isInteger(cfg.batchSize) && cfg.batchSize >= 1 && cfg.batchSize <= 100)) problems.push('BATCH_SIZE must be an integer 1-100.');
  if (!(Number.isInteger(cfg.maxRetries) && cfg.maxRetries >= 1 && cfg.maxRetries <= 10)) problems.push('MAX_RETRIES must be an integer 1-10.');
  if (!(cfg.workerIntervalMs >= 1000 && cfg.workerIntervalMs <= 3600000)) problems.push('WORKER_INTERVAL_MS must be 1000-3600000.');
  if (!(Number.isInteger(cfg.maxOpenJobsPerTech) && cfg.maxOpenJobsPerTech >= 1 && cfg.maxOpenJobsPerTech <= 1000)) problems.push('MAX_OPEN_JOBS_PER_TECH must be an integer 1-1000.');
  if (!(Number.isInteger(cfg.providerConcurrency) && cfg.providerConcurrency >= 1 && cfg.providerConcurrency <= 20)) problems.push('PROVIDER_CONCURRENCY must be an integer 1-20.');
  if (!(Number.isInteger(cfg.maxQueuedNotifications) && cfg.maxQueuedNotifications >= 10 && cfg.maxQueuedNotifications <= 1000000)) problems.push('MAX_QUEUED_NOTIFICATIONS must be an integer 10-1000000.');
  if (!(Number.isInteger(cfg.maxConcurrentRequests) && cfg.maxConcurrentRequests >= 1 && cfg.maxConcurrentRequests <= 10000)) problems.push('MAX_CONCURRENT_REQUESTS must be an integer 1-10000.');
  if (!(cfg.port >= 1 && cfg.port <= 65535)) problems.push('PORT must be 1-65535.');
  if (problems.length) {
    const e = new Error('Invalid configuration:\n- ' + problems.join('\n- '));
    e.code = 'CONFIG'; throw e;
  }
  cfg.deliveryMode = (cfg.resendApiKey && cfg.emailFrom) ? 'resend' : 'simulated';
  // Honest storage label for /health: /tmp on serverless is ephemeral.
  cfg.storageMode = cfg.dbPath === ':memory:' ? 'memory'
    : (serverless && cfg.dbPath.startsWith('/tmp/')) ? 'ephemeral' : 'persistent';
  return cfg;
}
module.exports = { loadConfig };
