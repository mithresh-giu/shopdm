const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

function getConfig(overrides = {}) {
  const nodeEnv = overrides.nodeEnv || process.env.NODE_ENV || 'development';
  const jwtSecret = overrides.jwtSecret || process.env.JWT_SECRET || '';
  const appUrl = overrides.appUrl || process.env.APP_URL ||
    (process.env.NETLIFY === 'true' ? 'https://shopdm.netlify.app' : process.env.URL || 'http://localhost:8888');

  return {
    nodeEnv,
    isProduction: nodeEnv === 'production' || Boolean(process.env.NETLIFY),
    encryptionKey: overrides.encryptionKey ?? process.env.ENCRYPTION_KEY ?? '',
    sentryDsn: overrides.sentryDsn ?? process.env.SENTRY_DSN ?? '',
    databaseUrl: overrides.databaseUrl ?? process.env.NETLIFY_DB_URL ?? process.env.DATABASE_URL ?? '',
    jwtSecret,
    googleClientId: String(overrides.googleClientId ?? process.env.GOOGLE_CLIENT_ID ?? '').trim(),
    adminEmail: String(overrides.adminEmail ?? process.env.ADMIN_EMAIL ?? '').trim().toLowerCase(),
    adminSetupToken: String(overrides.adminSetupToken ?? process.env.ADMIN_SETUP_TOKEN ?? ''),
    geminiApiKey: overrides.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '',
    geminiTextModel: overrides.geminiTextModel || process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite',
    geminiVisionModel: overrides.geminiVisionModel || process.env.GEMINI_VISION_MODEL || 'gemini-3.5-flash-lite',
    emailApiKey: overrides.emailApiKey ?? process.env.EMAIL_API_KEY ?? '',
    emailFrom: overrides.emailFrom || process.env.EMAIL_FROM || 'noreply@shopdm.in',
    emailFromConfigured: Boolean(overrides.emailFrom || process.env.EMAIL_FROM),
    emailFromName: overrides.emailFromName || process.env.EMAIL_FROM_NAME || 'ShopDM Parcel Desk',
    msg91AuthKey: overrides.msg91AuthKey ?? process.env.MSG91_AUTH_KEY ?? '',
    msg91OtpTemplateId: String(overrides.msg91OtpTemplateId ?? process.env.MSG91_OTP_TEMPLATE_ID ?? '').trim(),
    // SMS authentication stays off unless it is deliberately enabled after launch.
    smsAuthEnabled: overrides.smsAuthEnabled ?? (String(process.env.SMS_AUTH_ENABLED || '').toLowerCase() === 'true'),
    appUrl: appUrl.replace(/\/+$/, ''),
    maxUploadMb: Number(overrides.maxUploadMb || process.env.MAX_UPLOAD_MB) || 5,
    maxUploadFiles: Number(overrides.maxUploadFiles || process.env.MAX_UPLOAD_FILES) || 5
  };
}

module.exports = { getConfig };
