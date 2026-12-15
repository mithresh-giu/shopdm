const crypto = require('crypto');

async function logAdminAction(db, { adminUserId, action, targetType, targetId = null, details = {} }) {
  await db.query(
    `INSERT INTO admin_audit_logs (id, admin_user_id, action, target_type, target_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [crypto.randomUUID(), adminUserId, action, targetType, targetId ? String(targetId) : null, JSON.stringify(details)]
  );
}

async function logServerError(db, { endpoint, errorCode, message, userId = null }) {
  try {
    await db.query(
      `INSERT INTO error_logs (id, endpoint, error_code, message, user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), endpoint, String(errorCode || 'ERROR'), String(message || '').slice(0, 500), userId]
    );
  } catch (_err) {
    // Do not mask primary error if error logging fails
  }
}

function parseSentryDsn(dsn) {
  try {
    const url = new URL(String(dsn || '').trim());
    const projectId = url.pathname.replace(/^\/+/, '');
    const publicKey = url.username;
    if (!url.protocol.startsWith('https') || !publicKey || !projectId) return null;
    return {
      envelopeUrl: `${url.origin}/api/${encodeURIComponent(projectId)}/envelope/`,
      authHeader: `Sentry sentry_version=7, sentry_key=${publicKey}, sentry_client=shopdm-serverless/2.0`
    };
  } catch {
    return null;
  }
}

async function reportToSentry(cfg, err, { endpoint = 'function', errorCode = 'INTERNAL_ERROR', fetchImpl = fetch } = {}) {
  const parsed = parseSentryDsn(cfg?.sentryDsn);
  if (!parsed) return false;
  try {
    const eventId = crypto.randomUUID().replace(/-/g, '');
    const headerLine = JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString() });
    const itemHeader = JSON.stringify({ type: 'event' });
    const payload = JSON.stringify({
      event_id: eventId,
      timestamp: Math.floor(Date.now() / 1000),
      level: 'error',
      platform: 'node',
      environment: cfg.nodeEnv || 'production',
      tags: { endpoint: String(endpoint), error_code: String(errorCode) },
      exception: {
        values: [
          {
            type: err?.name || 'Error',
            value: String(errorCode || err?.code || 'INTERNAL_ERROR')
          }
        ]
      }
    });
    const res = await fetchImpl(parsed.envelopeUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(2500),
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': parsed.authHeader
      },
      body: `${headerLine}\n${itemHeader}\n${payload}\n`
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

module.exports = { logAdminAction, logServerError, parseSentryDsn, reportToSentry };
