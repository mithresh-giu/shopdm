const { AppError } = require('./errors');
const DELIVERY_FAILURE_MESSAGE = "We couldn't send the email. Try again in a minute.";

function cleanProviderValue(value, maxLength = 240) {
  return String(value || '')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/(?:api-key|authorization|bearer|xkeysib)["'\s:=]+[^\s,"'}]+/gi, '[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, maxLength);
}

async function readBrevoError(response) {
  let payload = {};
  try {
    const raw = await response.text();
    try { payload = JSON.parse(raw); } catch { payload = { message: raw }; }
  } catch { /* Keep provider diagnostics non-fatal. */ }
  const code = cleanProviderValue(payload.code || payload.error || 'provider_error', 80)
    .replace(/[^A-Za-z0-9_.-]/g, '_');
  const message = cleanProviderValue(payload.message || payload.error_description || 'Brevo rejected the request.');
  const searchable = code + ' ' + message;
  return {
    code,
    message,
    unrecognizedIpAddress: /unrecognis[ed]+\s+ip|unrecogniz[ed]+\s+ip|unknown\s+ip|ip address.*(not|unauthori[sz]ed|whitelist)/i.test(searchable),
    accountPendingValidation: /account.*(pending|validation)|under[._ ]validation/i.test(searchable)
  };
}

function createEmailService(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const customSender = deps.sendMail || null;

  async function sendMail({ to, toName, subject, htmlContent, textContent, cfg }) {
    if (customSender) {
      return customSender({ to, toName, subject, htmlContent, textContent, cfg });
    }
    if (!cfg.emailApiKey) {
      console.warn(JSON.stringify({ event: 'email_not_configured', requiredVariable: 'EMAIL_API_KEY' }));
      throw new AppError(
        503,
        'EMAIL_NOT_CONFIGURED',
        DELIVERY_FAILURE_MESSAGE
      );
    }

    let res;
    try {
      res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(6000),
        headers: {
          'Content-Type': 'application/json',
          'api-key': cfg.emailApiKey,
          Accept: 'application/json'
        },
        body: JSON.stringify({
          sender: { email: cfg.emailFrom, name: cfg.emailFromName },
          to: [{ email: to, name: toName || to }],
          subject,
          htmlContent,
          textContent
        })
      });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'email_network_failed', errorCode: cleanProviderValue(error?.cause?.code || error?.name || 'network_error', 80) }));
      throw new AppError(502, 'EMAIL_PROVIDER_ERROR', DELIVERY_FAILURE_MESSAGE);
    }

    if (!res.ok || Number(res.status) < 200 || Number(res.status) >= 300) {
      const details = await readBrevoError(res);
      console.warn(JSON.stringify({ event: 'email_provider_rejected', status: res.status, ...details }));
      throw new AppError(502, 'EMAIL_PROVIDER_ERROR', DELIVERY_FAILURE_MESSAGE);
    }
    console.info(JSON.stringify({ event: 'email_provider_accepted', status: res.status }));
    return { sent: true };
  }

  async function sendVerificationEmail({ to, toName, token, cfg }) {
    return sendMail({
      to,
      toName,
      subject: 'Verify your ShopDM email address',
      textContent: `Welcome to ShopDM — The Parcel Desk.\n\nPaste this verification token in the app (valid for 24 hours):\n${token}`,
      htmlContent: `<p>Welcome to <strong>ShopDM — The Parcel Desk</strong>.</p><p>Paste this verification token in ShopDM (valid for 24 hours):</p><p><code>${token}</code></p>`,
      cfg
    });
  }

  async function sendPasswordResetEmail({ to, toName, token, cfg }) {
    return sendMail({
      to,
      toName,
      subject: 'Reset your ShopDM password',
      textContent: `Reset your ShopDM password in the app with this token (valid for 30 minutes):\n${token}\n\nIf you did not request this, ignore this email.`,
      htmlContent: `<p>Reset your <strong>ShopDM</strong> password in the app with this token (valid for 30 minutes):</p><p><code>${token}</code></p><p>If you did not request this, ignore this email.</p>`,
      cfg
    });
  }

  async function sendAdminTwoFactorCode({ to, toName, code, cfg }) {
    return sendMail({
      to,
      toName,
      subject: 'Your ShopDM Admin verification code',
      textContent: `Your 6-digit ShopDM login verification code is: ${code}\nIt expires in 10 minutes.`,
      htmlContent: `<p>Your 6-digit <strong>ShopDM</strong> login verification code is:</p><h2>${code}</h2><p>This code expires in 10 minutes.</p>`,
      cfg
    });
  }

  return {
    async sendLoginAlert({to,toName,cfg}) {
      const message = 'New sign-in to ShopDM at ' + new Date().toISOString() + '. If this was not you, reset your password immediately to sign out all devices.';
      return sendMail({to,toName,cfg,subject:'New ShopDM sign-in',textContent:message,htmlContent:'<p>'+message+'</p>'});
    },
    sendVerificationEmail,
    sendPasswordResetEmail,
    sendAdminTwoFactorCode
  };
}

module.exports = { createEmailService, readBrevoError, cleanProviderValue, DELIVERY_FAILURE_MESSAGE };
