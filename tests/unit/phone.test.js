const test = require('node:test');
const assert = require('node:assert/strict');
const { encryptAccountPhone, decryptAccountPhone } = require('../../lib/accountPhone');
const { createSmsService, isSmsConfigured, mobileForProvider } = require('../../lib/sms');
const { registerSchema, resetPasswordSchema } = require('../../lib/validation');

test('account phone values are authenticated ciphertext bound to the owning user', () => {
  const cfg = { encryptionKey: Buffer.alloc(32, 7).toString('hex') };
  const encrypted = encryptAccountPhone(cfg, 'seller-1', '9876543210');
  assert.match(encrypted, /^v1\./);
  assert.equal(encrypted.includes('9876543210'), false);
  assert.equal(decryptAccountPhone(cfg, 'seller-1', encrypted), '9876543210');
  assert.throws(() => decryptAccountPhone(cfg, 'seller-2', encrypted), error => error.code === 'PHONE_DATA_UNAVAILABLE');
  assert.equal(decryptAccountPhone(cfg, 'seller-1', null), '');
  assert.throws(() => encryptAccountPhone({ encryptionKey: 'missing' }, 'seller-1', '9876543210'), error => error.code === 'ENCRYPTION_NOT_CONFIGURED');
});

test('MSG91 OTP calls use Indian E.164 digits and verify provider success without exposing provider error details', async () => {
  const requests = [];
  const service = createSmsService({ fetchImpl: async (url, options) => {
    requests.push({ url: new URL(url), options });
    return new Response(JSON.stringify({ type: 'success', request_id: 'local-test-id' }), { status: 200 });
  } });
  const cfg = { smsAuthEnabled: true, encryptionKey: '7'.repeat(64), msg91AuthKey: 'local-fake-key', msg91OtpTemplateId: 'local-template' };
  await service.sendOtp({ phone: '+91 98765 43210', cfg });
  assert.equal(requests[0].url.origin, 'https://control.msg91.com');
  assert.equal(requests[0].url.pathname, '/api/v5/otp');
  assert.equal(requests[0].url.searchParams.get('mobile'), '919876543210');
  assert.equal(requests[0].url.searchParams.get('otp_length'), '6');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(await service.verifyOtp({ phone: '9876543210', code: '123456', cfg }), true);
  assert.equal(requests[1].url.pathname, '/api/v5/otp/verify');
  assert.equal(requests[1].url.searchParams.get('otp'), '123456');
  assert.equal(mobileForProvider('09876543210'), '919876543210');

  const failing = createSmsService({ fetchImpl: async () => new Response(JSON.stringify({ message: 'private provider response' }), { status: 401 }) });
  const warnings = [];
  const oldWarn = console.warn;
  console.warn = value => warnings.push(String(value));
  try {
    await assert.rejects(failing.sendOtp({ phone: '9876543210', cfg }), error => error.code === 'SMS_PROVIDER_ERROR' && !error.message.includes('private provider response'));
  } finally {
    console.warn = oldWarn;
  }
  assert.equal(warnings.some(value => value.includes('private provider response') || value.includes('local-fake-key')), false);
});

test('email signup ignores legacy optional phone fields and SMS requires explicit readiness', () => {
  const base = { terms: true, name: 'Test Seller', email: 'seller@example.test', password: 'Password123!', shopName: 'Test Shop' };
  assert.equal(registerSchema.safeParse(base).success, true);
  const legacyPhone = registerSchema.safeParse({ ...base, phone: 'not-a-phone', phoneConsent: false });
  assert.equal(legacyPhone.success, true);
  assert.equal(Object.hasOwn(legacyPhone.data, 'phone'), false);
  assert.equal(isSmsConfigured({ msg91AuthKey: 'key', msg91OtpTemplateId: 'template' }), false);
  assert.equal(isSmsConfigured({ smsAuthEnabled: true, msg91AuthKey: 'key', msg91OtpTemplateId: 'template' }), false);
  assert.equal(isSmsConfigured({ smsAuthEnabled: true, encryptionKey: '7'.repeat(64), msg91AuthKey: 'key', msg91OtpTemplateId: 'template' }), true);
  assert.equal(resetPasswordSchema.safeParse({ email: 'seller@example.test', channel: 'SMS', code: '123456', newPassword: 'NewPassword123!' }).success, true);
  assert.equal(resetPasswordSchema.safeParse({ email: 'seller@example.test', channel: 'SMS', code: '12345', newPassword: 'NewPassword123!' }).success, false);
});
