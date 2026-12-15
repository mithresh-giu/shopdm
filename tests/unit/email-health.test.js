const test = require('node:test');
const assert = require('node:assert/strict');
const { AppError } = require('../../lib/errors');
const { handleEmailHealth } = require('../../lib/handlers/emailHealthHandler');

function context(overrides = {}) {
  return {
    method: 'GET', headers: {}, db: { query: async () => ({ rows: [] }) },
    cfg: { emailApiKey: 'private-api-key-test', emailFrom: 'sender@example.test', emailFromConfigured: true },
    deps: {
      authenticateRequest: async () => ({ role: 'ADMIN', mfa: true }),
      assertAdmin: () => {},
      fetchImpl: async () => { throw Error('unexpected fetch'); }
    },
    ...overrides
  };
}

test('email health rejects non-admins before calling Brevo', async () => {
  let calls = 0;
  const reqCtx = context({ deps: {
    authenticateRequest: async () => ({ role: 'USER' }),
    assertAdmin: () => { throw new AppError(403, 'FORBIDDEN_ADMIN_ONLY', 'Administrator privileges required.'); },
    fetchImpl: async () => { calls++; }
  } });
  await assert.rejects(handleEmailHealth(reqCtx), error => error.code === 'FORBIDDEN_ADMIN_ONLY');
  assert.equal(calls, 0);
});

test('email health only reports booleans and provider status, never credentials or sender addresses', async () => {
  const responses = [
    new Response(JSON.stringify({ email: 'account@example.test', relay: { enabled: true } }), { status: 200 }),
    new Response(JSON.stringify({ senders: [{ email: 'sender@example.test', active: true }] }), { status: 200 })
  ];
  const reqCtx = context({ deps: {
    authenticateRequest: async () => ({ role: 'ADMIN', mfa: true }),
    assertAdmin: () => {},
    fetchImpl: async () => responses.shift()
  } });
  const result = await handleEmailHealth(reqCtx);
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.ok, true);
  assert.deepEqual(result.body.variables, { EMAIL_API_KEY: true, EMAIL_FROM: true });
  assert.equal(result.body.brevo.keyAccepted, true);
  assert.equal(result.body.brevo.configuredSenderFound, true);
  assert.equal(result.body.brevo.configuredSenderActive, true);
  const output = JSON.stringify(result.body);
  assert.doesNotMatch(output, /private-api-key-test|sender@example\.test|account@example\.test/);
});

test('email health identifies missing configuration without contacting Brevo', async () => {
  let calls = 0;
  const reqCtx = context({
    cfg: { emailApiKey: '', emailFrom: 'noreply@shopdm.in', emailFromConfigured: false },
    deps: {
      authenticateRequest: async () => ({ role: 'ADMIN', mfa: true }),
      assertAdmin: () => {}, fetchImpl: async () => { calls++; }
    }
  });
  const result = await handleEmailHealth(reqCtx);
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.variables.EMAIL_API_KEY, false);
  assert.equal(result.body.variables.EMAIL_FROM, false);
  assert.equal(calls, 0);
});

test('email health requires a signed-in admin before reading credentials', async () => {
  const reqCtx = context({ deps: { fetchImpl: async () => { throw Error('must not reach Brevo'); } } });
  await assert.rejects(handleEmailHealth(reqCtx), error => error.code === 'UNAUTHORIZED');
});
