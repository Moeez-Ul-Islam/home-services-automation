'use strict';
/* Auth: scrypt password hashing, HS256 bearer tokens (8h expiry),
   server-side revocation on logout, role checks per route. */
const crypto = require('crypto');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 64);
  return 'scrypt$' + salt.toString('base64') + '$' + hash.toString('base64');
}
function verifyPassword(pw, stored) {
  try {
    const [, saltB64, hashB64] = String(stored).split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(String(pw), Buffer.from(saltB64, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) { return false; }
}
const b64url = buf => Buffer.from(buf).toString('base64url');
function signToken(secret, user, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: user.id, email: user.email, role: user.role,
    technicianId: user.technician_id || null,
    jti: crypto.randomUUID(), iat: now, exp: now + (ttlSec || 8 * 3600),
  }));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + sig;
}
function verifyToken(secret, token, db) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest();
  let actual; try { actual = Buffer.from(parts[2], 'base64url'); } catch (_) { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  let payload; try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); } catch (_) { return null; }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  if (db) {
    if (db.prepare('SELECT jti FROM revoked_tokens WHERE jti=?').get(payload.jti)) return null;
    const u = db.prepare('SELECT id,email,role,technician_id FROM users WHERE id=?').get(payload.sub);
    if (!u) return null; // deleted user: token dies with the account
    payload.email = u.email; payload.role = u.role; payload.technicianId = u.technician_id || null;
  }
  return payload;
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}
module.exports = { hashPassword, verifyPassword, signToken, verifyToken, safeEqual };
