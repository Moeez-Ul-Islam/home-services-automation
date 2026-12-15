'use strict';
/* Delivery provider. Real email via Resend when RESEND_API_KEY + EMAIL_FROM
   are set (verified sender/domain required by Resend for non-owner
   recipients). Otherwise simulated: logged, never silently claimed sent.

   Every send carries the notification id as the provider Idempotency-Key:
   if this process crashes after the provider accepted the email but before
   the outbox row is marked SENT, the reclaim-and-resend is deduped by the
   provider instead of emailing the customer twice. Provider 429s surface
   their Retry-After so the outbox backs off instead of hammering. */
function parseRetryAfterMs(value) {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
function makeSender(cfg, log) {
  if (cfg.deliveryMode === 'resend') {
    return async function send({ to, kind, body, idempotencyKey }) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.resendApiKey, 'Content-Type': 'application/json',
          ...(idempotencyKey ? { 'Idempotency-Key': String(idempotencyKey) } : {}) },
        body: JSON.stringify({ from: cfg.emailFrom, to: [to], subject: 'Home Services update: ' + kind, text: body }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const e = new Error('Resend HTTP ' + res.status);
        e.status = res.status;
        e.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        throw e;
      }
      return true;
    };
  }
  return async function sendSimulated({ to, kind }) {
    log('info', 'delivery_simulated', { to, kind });
    return true;
  };
}
module.exports = { makeSender, parseRetryAfterMs };
