const test = require('node:test');
const assert = require('node:assert/strict');
const { createEndpoint } = require('../../lib/http');

test('production origins are normalized, HTTPS allowlisted, and independent of fetch-site/Host', async t => {
  const diagnostics = [];
  t.mock.method(console, 'warn', line => diagnostics.push(JSON.parse(line)));
  const cfg = { isProduction: true, appUrl: 'https://shopdm.netlify.app' };
  const endpoint = createEndpoint(async () => ({ body: { ok: true } }), {
    getConfig: () => cfg,
    db: { query: async () => ({ rows: [] }) }
  });
  async function call(headers) {
    return endpoint({ httpMethod: 'POST', path: '/api/auth/login', headers, body: '{}' });
  }

  const allowlisted = await call({
    Origin: 'https://shopdm.netlify.app',
    'Sec-Fetch-Site': 'cross-site',
    Host: 'attacker.invalid',
    'X-Forwarded-Host': 'attacker.invalid'
  });
  assert.equal(allowlisted.statusCode, 200);
  assert.equal(diagnostics.at(-1).reason, 'allowlisted_origin; sec-fetch-site_advisory');
  assert.equal(diagnostics.at(-1).origin, 'https://shopdm.netlify.app');
  assert.equal(diagnostics.at(-1).expectedOrigin, 'https://shopdm.netlify.app');
  assert.equal(diagnostics.at(-1).secFetchSite, 'cross-site');
  assert.equal(diagnostics.at(-1).isProduction, true);
  assert.equal(JSON.stringify(diagnostics.at(-1)).includes('body'), false);

  for (const [headers, reason] of [
    [{}, 'missing_origin'],
    [{ origin: 'https://shopdm.netlify.app/path' }, 'malformed_origin'],
    [{ origin: 'not-an-origin' }, 'malformed_origin'],
    [{ origin: 'https://attacker.invalid' }, 'origin_mismatch'],
    [{ origin: 'http://shopdm.netlify.app' }, 'origin_must_use_https']
  ]) {
    const rejected = await call(headers);
    assert.equal(rejected.statusCode, 403, reason);
    assert.equal(JSON.parse(rejected.body).error.code, 'INVALID_ORIGIN');
    assert.equal(diagnostics.at(-1).reason, reason);
  }
});

test('all deployed authentication functions share the production origin policy', async t => {
  const envKeys = ['NETLIFY', 'NODE_ENV', 'APP_URL', 'DATABASE_URL', 'GOOGLE_CLIENT_ID'];
  const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.NETLIFY = 'true';
  process.env.NODE_ENV = 'production';
  process.env.APP_URL = 'https://shopdm.netlify.app';
  delete process.env.DATABASE_URL;
  delete process.env.GOOGLE_CLIENT_ID;
  t.mock.method(console, 'warn', () => {});

  const routes = [
    'auth-login', 'auth-register', 'auth-logout', 'auth-refresh',
    'auth-forgot-password', 'auth-reset-password', 'auth-2fa-verify', 'auth-google'
  ];
  for (const name of routes) {
    const fn = require('../../netlify/functions/' + name).handler;
    const response = await fn({
      httpMethod: 'POST',
      path: '/api/' + name.replace('auth-', 'auth/').replaceAll('-', '/'),
      headers: {
        Origin: 'https://shopdm.netlify.app',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json'
      },
      body: '{}'
    });
    assert.notEqual(response.statusCode, 403, name + ' rejected the trusted Origin');
  }
});

test('local development accepts only loopback origins on dynamic ports', async () => {
  const endpoint = createEndpoint(async () => ({ body: { ok: true } }), {
    getConfig: () => ({ isProduction: false, appUrl: 'http://localhost:4000' }),
    db: { query: async () => ({ rows: [] }) }
  });
  const allowed = await endpoint({ httpMethod:'POST', path:'/api/auth/login', headers:{Origin:'http://127.0.0.1:59237'}, body:'{}' });
  const rejected = await endpoint({ httpMethod:'POST', path:'/api/auth/login', headers:{Origin:'http://attacker.invalid:59237'}, body:'{}' });
  assert.equal(allowed.statusCode,200);
  assert.equal(rejected.statusCode,403);
});
