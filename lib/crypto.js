const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { AppError } = require('./errors');

const SESSION_COOKIE_NAME = 'shopdm_session';

async function hashPassword(plain) {
  return bcrypt.hash(plain, 12);
}

async function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function generateRandomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateNumericCode(length = 6) {
  const max = 10 ** length;
  const num = crypto.randomInt(0, max);
  return String(num).padStart(length, '0');
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function assertJwtSecret(cfg) {
  if (!cfg.jwtSecret || cfg.jwtSecret.length < 32) {
    throw new AppError(503, 'AUTH_NOT_CONFIGURED', 'JWT_SECRET must be configured on the server.');
  }
}

function signSessionJwt(payload, cfg) {
  assertJwtSecret(cfg);
  return jwt.sign(
    { userId: payload.userId, shopId: payload.shopId, sid: payload.sid, type: 'session' },
    cfg.jwtSecret,
    { expiresIn: '15m' }
  );
}

function verifySessionJwt(token, cfg) {
  assertJwtSecret(cfg);
  const decoded = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] });
  if (!decoded || decoded.type !== 'session' || !decoded.userId || !decoded.shopId || !decoded.sid) {
    throw new AppError(401, 'INVALID_SESSION', 'Invalid session token.');
  }
  return decoded;
}

function signTwoFactorChallenge(userId, cfg, challengeId) {
  assertJwtSecret(cfg);
  return jwt.sign(
    { userId, challengeId, type: '2fa_challenge' },
    cfg.jwtSecret,
    { expiresIn: '10m' }
  );
}

function verifyTwoFactorChallenge(token, cfg) {
  assertJwtSecret(cfg);
  const decoded = jwt.verify(token, cfg.jwtSecret, { algorithms: ['HS256'] });
  if (!decoded || decoded.type !== '2fa_challenge' || !decoded.userId) {
    throw new AppError(401, 'INVALID_2FA_CHALLENGE', 'Two-factor challenge expired or invalid.');
  }
  return decoded;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function buildSessionCookie(token, { isProduction = false, isHttps = false } = {}, remember = true) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict'
  ];
  if (remember) parts.push(`Max-Age=${900}`);
  if (isProduction || isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function buildClearSessionCookie({ isProduction = false, isHttps = false } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    'Max-Age=0'
  ];
  if (isProduction || isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

module.exports = {
  SESSION_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  hashToken,
  generateRandomToken,
  generateNumericCode,
  timingSafeEqualStr,
  signSessionJwt,
  verifySessionJwt,
  signTwoFactorChallenge,
  verifyTwoFactorChallenge,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie
};
