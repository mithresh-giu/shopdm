const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { AppError } = require('./errors');

function encryptionKey(cfg) {
  if (!/^[a-fA-F0-9]{64}$/.test(cfg.encryptionKey || '')) {
    throw new AppError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Phone number encryption is not configured.');
  }
  return Buffer.from(cfg.encryptionKey, 'hex');
}

function encryptAccountPhone(cfg, userId, phone) {
  if (!phone) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(cfg), iv);
  cipher.setAAD(Buffer.from('account-phone:v1:' + userId));
  const encrypted = Buffer.concat([cipher.update(String(phone), 'utf8'), cipher.final()]);
  return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decryptAccountPhone(cfg, userId, value) {
  if (!value) return '';
  const key = encryptionKey(cfg);
  try {
    if (!String(value).startsWith('v1.')) throw Error();
    const bytes = Buffer.from(String(value).slice(3), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from('account-phone:v1:' + userId));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new AppError(503, 'PHONE_DATA_UNAVAILABLE', 'Saved phone data could not be opened. Check the server encryption key.');
  }
}

module.exports = { encryptAccountPhone, decryptAccountPhone };
