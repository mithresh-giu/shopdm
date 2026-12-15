const { AppError } = require('../errors');
const { authenticateRequest, assertAdmin } = require('../auth');
const { readBrevoError } = require('../email');

async function handleEmailHealth(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const authenticate = reqCtx.deps?.authenticateRequest || authenticateRequest;
  const requireAdmin = reqCtx.deps?.assertAdmin || assertAdmin;
  const auth = await authenticate(reqCtx.db, reqCtx, reqCtx.cfg);
  requireAdmin(auth);

  const keyConfigured = Boolean(reqCtx.cfg.emailApiKey);
  const senderConfigured = Boolean(reqCtx.cfg.emailFromConfigured ?? process.env.EMAIL_FROM);
  const result = {
    variables: { EMAIL_API_KEY: keyConfigured, EMAIL_FROM: senderConfigured },
    brevo: {
      accountHttpStatus: null,
      keyAccepted: false,
      transactionalRelayEnabled: null,
      sendersHttpStatus: null,
      configuredSenderFound: false,
      configuredSenderActive: null,
      unrecognizedIpAddress: false,
      accountPendingValidation: false
    }
  };
  if (!keyConfigured) {
    return { statusCode: 503, body: { ok: false, ...result } };
  }

  const fetchImpl = reqCtx.deps?.fetchImpl || fetch;
  const headers = { 'api-key': reqCtx.cfg.emailApiKey, Accept: 'application/json' };
  let accountResponse;
  try {
    accountResponse = await fetchImpl('https://api.brevo.com/v3/account', {
      method: 'GET', headers, signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    return { statusCode: 502, body: { ok: false, ...result, error: { code: 'BREVO_ACCOUNT_CHECK_FAILED', errorCode: String(error?.cause?.code || error?.name || 'network_error').slice(0, 80) } } };
  }
  result.brevo.accountHttpStatus = accountResponse.status;
  result.brevo.keyAccepted = accountResponse.ok;
  if (!accountResponse.ok) {
    const safe = await readBrevoError(accountResponse);
    result.brevo.unrecognizedIpAddress = safe.unrecognizedIpAddress;
    result.brevo.accountPendingValidation = safe.accountPendingValidation;
    return { statusCode: 503, body: { ok: false, ...result, error: { code: safe.code, message: safe.message } } };
  }

  let account = {};
  try { account = await accountResponse.json(); } catch { /* Status remains the key acceptance signal. */ }
  result.brevo.transactionalRelayEnabled = typeof account?.relay?.enabled === 'boolean' ? account.relay.enabled : null;

  let sendersResponse;
  try {
    sendersResponse = await fetchImpl('https://api.brevo.com/v3/senders', {
      method: 'GET', headers, signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    return { statusCode: 502, body: { ok: false, ...result, error: { code: 'BREVO_SENDERS_CHECK_FAILED', errorCode: String(error?.cause?.code || error?.name || 'network_error').slice(0, 80) } } };
  }
  result.brevo.sendersHttpStatus = sendersResponse.status;
  if (!sendersResponse.ok) {
    const safe = await readBrevoError(sendersResponse);
    result.brevo.unrecognizedIpAddress = safe.unrecognizedIpAddress;
    result.brevo.accountPendingValidation = safe.accountPendingValidation;
    return { statusCode: 503, body: { ok: false, ...result, error: { code: safe.code, message: safe.message } } };
  }

  let senders = [];
  try { senders = (await sendersResponse.json()).senders || []; } catch { /* Treat an unexpected response as no sender match. */ }
  const configuredEmail = String(reqCtx.cfg.emailFrom || '').trim().toLowerCase();
  const sender = senders.find(item => String(item.email || '').trim().toLowerCase() === configuredEmail);
  result.brevo.configuredSenderFound = Boolean(sender);
  result.brevo.configuredSenderActive = sender ? Boolean(sender.active) : null;
  const ok = result.brevo.keyAccepted && result.brevo.configuredSenderActive === true && result.brevo.transactionalRelayEnabled !== false;
  return { statusCode: ok ? 200 : 503, body: { ok, ...result } };
}

module.exports = { handleEmailHealth };
