const { AppError } = require('./errors');
const { normalizeIndianPhone } = require('./validation');

const SMS_FAILURE_MESSAGE = 'SMS could not be sent. Try again shortly.';
const SMS_NOT_CONFIGURED_MESSAGE = 'Phone and SMS authentication are temporarily paused. Use email verification and recovery.';

function isSmsConfigured(cfg = {}) {
  return cfg.smsAuthEnabled === true &&
    Boolean(cfg.msg91AuthKey && cfg.msg91OtpTemplateId) &&
    /^[a-fA-F0-9]{64}$/.test(cfg.encryptionKey || '');
}

function mobileForProvider(phone) {
  const normalized = normalizeIndianPhone(phone);
  if (!/^[6-9]\d{9}$/.test(normalized)) {
    throw new AppError(400, 'INVALID_PHONE', 'Enter a valid 10-digit Indian mobile number.');
  }
  return '91' + normalized;
}

function createSmsService(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;

  function assertConfigured(cfg) {
    if (!isSmsConfigured(cfg)) {
      throw new AppError(503, 'SMS_NOT_CONFIGURED', SMS_NOT_CONFIGURED_MESSAGE);
    }
  }

  async function sendOtp({ phone, cfg }) {
    assertConfigured(cfg);
    const mobile = mobileForProvider(phone);
    const url = new URL('https://control.msg91.com/api/v5/otp');
    url.searchParams.set('template_id', String(cfg.msg91OtpTemplateId));
    url.searchParams.set('mobile', mobile);
    url.searchParams.set('otp_length', '6');
    url.searchParams.set('otp_expiry', '10');
    url.searchParams.set('realTimeResponse', '1');
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { authkey: cfg.msg91AuthKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: '{}'
      });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'sms_network_failed', errorCode: String(error?.cause?.code || error?.name || 'network_error').slice(0, 60) }));
      throw new AppError(502, 'SMS_PROVIDER_ERROR', SMS_FAILURE_MESSAGE);
    }
    let payload = {};
    try { payload = await response.json(); } catch { /* response is handled as a provider rejection */ }
    if (!response.ok || String(payload?.type || '').toLowerCase() !== 'success' || !payload?.request_id) {
      console.warn(JSON.stringify({ event: 'sms_provider_rejected', status: response.status }));
      throw new AppError(502, 'SMS_PROVIDER_ERROR', SMS_FAILURE_MESSAGE);
    }
    console.info(JSON.stringify({ event: 'sms_provider_accepted', status: response.status }));
    return { accepted: true };
  }

  async function verifyOtp({ phone, code, cfg }) {
    assertConfigured(cfg);
    const url = new URL('https://control.msg91.com/api/v5/otp/verify');
    url.searchParams.set('mobile', mobileForProvider(phone));
    url.searchParams.set('otp', String(code));
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
        headers: { authkey: cfg.msg91AuthKey, Accept: 'application/json' }
      });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'sms_verify_network_failed', errorCode: String(error?.cause?.code || error?.name || 'network_error').slice(0, 60) }));
      throw new AppError(502, 'SMS_PROVIDER_ERROR', SMS_FAILURE_MESSAGE);
    }
    let payload = {};
    try { payload = await response.json(); } catch { /* invalid provider response */ }
    if (!response.ok) {
      console.warn(JSON.stringify({ event: 'sms_verify_provider_rejected', status: response.status }));
      throw new AppError(502, 'SMS_PROVIDER_ERROR', SMS_FAILURE_MESSAGE);
    }
    return String(payload?.type || '').toLowerCase() === 'success';
  }

  return { sendOtp, verifyOtp };
}

module.exports = { createSmsService, isSmsConfigured, mobileForProvider, SMS_FAILURE_MESSAGE, SMS_NOT_CONFIGURED_MESSAGE };
