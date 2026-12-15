'use strict';
/* Delivery provider. Real email via Resend when RESEND_API_KEY + EMAIL_FROM
   are set (verified sender/domain required by Resend for non-owner
   recipients). Otherwise simulated: logged, never silently claimed sent. */
function makeSender(cfg, log) {
  if (cfg.deliveryMode === 'resend') {
    return async function send({ to, kind, body }) {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + cfg.resendApiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: cfg.emailFrom, to: [to], subject: 'Home Services update: ' + kind, text: body }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error('Resend HTTP ' + res.status);
      return true;
    };
  }
  return async function sendSimulated({ to, kind }) {
    log('info', 'delivery_simulated', { to, kind });
    return true;
  };
}
module.exports = { makeSender };
