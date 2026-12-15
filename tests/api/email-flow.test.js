const test = require('node:test');
const assert = require('node:assert/strict');
const { createEndpoint } = require('../../lib/http');
const { handleRegister, handleLogin } = require('../../lib/handlers/authHandlers');
const { createTestPgDb, createTestConfig } = require('../helpers/pgMemDb');

test('failed Brevo delivery never claims signup email was sent; correct unverified login gets resend guidance', async t => {
  const db = await createTestPgDb();
  t.after(() => db.pool.end());
  const cfg = createTestConfig({ appUrl: 'http://localhost:4000', emailApiKey: 'test-api-key' });
  const emailService = {
    async sendVerificationEmail() { throw Object.assign(new Error("We couldn't send the email. Try again in a minute."), { code: 'EMAIL_PROVIDER_ERROR', statusCode: 502 }); }
  };
  const deps = { db, getConfig: () => cfg, emailService };
  const register = createEndpoint(handleRegister, deps);
  const login = createEndpoint(handleLogin, deps);
  const headers = { Origin: cfg.appUrl, 'Content-Type': 'application/json' };
  const credentials = { name:'Test Seller', email:'unverified@example.test', password:'SafeTestPassword123!', shopName:'Test Shop', terms:true };

  const signup = await register({ httpMethod:'POST', path:'/api/auth/register', headers, body:JSON.stringify(credentials) });
  const signupBody = JSON.parse(signup.body);
  assert.equal(signup.statusCode,201);
  assert.equal(signupBody.emailSent,false);
  assert.equal(signupBody.message,"We couldn't send the email. Try again in a minute.");
  assert.doesNotMatch(signupBody.message,/sent/i);

  const correctPassword = await login({ httpMethod:'POST', path:'/api/auth/login', headers, body:JSON.stringify({email:credentials.email,password:credentials.password}) });
  assert.equal(correctPassword.statusCode,403);
  assert.equal(JSON.parse(correctPassword.body).error.code,'EMAIL_NOT_VERIFIED');
  assert.equal(JSON.parse(correctPassword.body).error.message,'Please verify your email first.');

  const wrongPassword = await login({ httpMethod:'POST', path:'/api/auth/login', headers, body:JSON.stringify({email:credentials.email,password:'wrong-password'}) });
  assert.equal(wrongPassword.statusCode,401);
  assert.equal(JSON.parse(wrongPassword.body).error.code,'INVALID_CREDENTIALS');
});
