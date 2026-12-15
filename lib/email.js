const { AppError } = require('./errors');

function createEmailService(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const customSender = deps.sendMail || null;

  async function sendMail({ to, toName, subject, htmlContent, textContent, cfg }) {
    if (customSender) {
      return customSender({ to, toName, subject, htmlContent, textContent, cfg });
    }
    if (!cfg.emailApiKey) {
      throw new AppError(
        503,
        'EMAIL_NOT_CONFIGURED',
        'Transactional email is not configured. Set EMAIL_API_KEY (Brevo) in environment variables.'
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
    } catch {
      console.warn(JSON.stringify({ event: 'email_network_failed' }));
      throw new AppError(502, 'EMAIL_PROVIDER_ERROR', 'Email delivery failed. Try again later.');
    }

    if (!res.ok) {
      console.warn(JSON.stringify({ event: 'email_provider_rejected', status: res.status }));
      throw new AppError(502, 'EMAIL_PROVIDER_ERROR', 'Email delivery failed. Try again later.');
    }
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

module.exports = { createEmailService };
