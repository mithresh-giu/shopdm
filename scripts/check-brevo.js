const { getConfig } = require('../lib/config');
const { readBrevoError } = require('../lib/email');

async function main() {
  const cfg = getConfig();
  const recipient = String(process.env.BREVO_TEST_RECIPIENT || '').trim();
  console.log('EMAIL_API_KEY: ' + (cfg.emailApiKey ? 'configured' : 'missing'));
  console.log('EMAIL_FROM: ' + (cfg.emailFromConfigured ? 'configured' : 'missing'));
  console.log('BREVO_TEST_RECIPIENT: ' + (recipient ? 'configured' : 'missing'));
  if (!cfg.emailApiKey || !cfg.emailFromConfigured || !recipient) {
    console.log('Brevo checks not run. Set the missing values in the local environment; do not paste them into chat.');
    process.exitCode = 2;
    return;
  }

  const headers = { 'api-key': cfg.emailApiKey, Accept: 'application/json' };
  async function call(method, path, body) {
    return fetch('https://api.brevo.com' + path, {
      method,
      headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000)
    });
  }

  let account;
  try {
    account = await call('GET', '/v3/account');
    console.log('GET /v3/account: HTTP ' + account.status);
    if (!account.ok) {
      const safe = await readBrevoError(account);
      console.log(JSON.stringify({ errorCode: safe.code, message: safe.message, unrecognizedIpAddress: safe.unrecognizedIpAddress, accountPendingValidation: safe.accountPendingValidation }));
      process.exitCode = 1;
      return;
    }
    const accountBody = await account.json().catch(() => ({}));
    console.log('Transactional relay enabled: ' + (typeof accountBody?.relay?.enabled === 'boolean' ? accountBody.relay.enabled : 'not reported'));
  } catch (error) {
    console.log('GET /v3/account: network error (' + String(error?.cause?.code || error?.name || 'network_error').slice(0, 80) + ')');
    process.exitCode = 1;
    return;
  }

  let sendersResponse;
  try {
    sendersResponse = await call('GET', '/v3/senders');
    console.log('GET /v3/senders: HTTP ' + sendersResponse.status);
  } catch (error) {
    console.log('GET /v3/senders: network error (' + String(error?.cause?.code || error?.name || 'network_error').slice(0, 80) + ')');
    process.exitCode = 1;
    return;
  }

  let senderActive = false;
  if (!sendersResponse.ok) {
    const safe = await readBrevoError(sendersResponse);
    console.log(JSON.stringify({ errorCode: safe.code, message: safe.message, unrecognizedIpAddress: safe.unrecognizedIpAddress, accountPendingValidation: safe.accountPendingValidation }));
  } else {
    const body = await sendersResponse.json().catch(() => ({}));
    const sender = (body.senders || []).find(item => String(item.email || '').trim().toLowerCase() === cfg.emailFrom.trim().toLowerCase());
    senderActive = Boolean(sender?.active);
    console.log(JSON.stringify({ configuredSenderFound: Boolean(sender), configuredSenderActive: sender ? senderActive : null }));
  }

  let sendResponse;
  try {
    sendResponse = await call('POST', '/v3/smtp/email', {
      sender: { email: cfg.emailFrom, name: cfg.emailFromName },
      to: [{ email: recipient }],
      subject: 'ShopDM Brevo delivery test',
      textContent: 'This is the one-time ShopDM email delivery test requested by the account owner.'
    });
    console.log('POST /v3/smtp/email: HTTP ' + sendResponse.status);
    if (!sendResponse.ok) {
      const safe = await readBrevoError(sendResponse);
      console.log(JSON.stringify({ errorCode: safe.code, message: safe.message, unrecognizedIpAddress: safe.unrecognizedIpAddress, accountPendingValidation: safe.accountPendingValidation }));
      process.exitCode = 1;
    }
  } catch (error) {
    console.log('POST /v3/smtp/email: network error (' + String(error?.cause?.code || error?.name || 'network_error').slice(0, 80) + ')');
    process.exitCode = 1;
  }
}

main().catch(() => {
  console.log('Brevo diagnostic failed before receiving an HTTP response. No secret or request body was logged.');
  process.exitCode = 1;
});
