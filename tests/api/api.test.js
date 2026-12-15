const test = require('node:test');
const assert = require('node:assert/strict');
const { AppError } = require('../../lib/errors');
const { createLocalDevServer } = require('../../dev-server');
const {
  createTestPgDb,
  createTestConfig,
  createTestEmailSpy,
  createTestAiSpy,
  createTestSmsSpy
} = require('../helpers/pgMemDb');

async function startTestServer(cfgOverrides = {}, extraDeps = {}) {
  const db = await createTestPgDb();
  const cfg = createTestConfig(cfgOverrides);
  const emailService = createTestEmailSpy();
  const aiExtractor = createTestAiSpy();

  const server = createLocalDevServer({
    db,
    getConfig: () => cfg,
    emailService,
    aiExtractor,
    ...extraDeps
  });

  const baseUrl = 'http://127.0.0.1';
  const send = require('../helpers/inProcess').inProcessFetch(server);
  return {
    send,
    db,
    cfg,
    emailService,
    aiExtractor,
    smsService: extraDeps.smsService,
    baseUrl,
    close: () => db.pool.end()
  };
}

class CookieClient {
  constructor({baseUrl,send}) {
    this.send = send;
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }

  async req(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (this.cookies.size > 0) {
      headers.Cookie = Array.from(this.cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }
    if (options.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.json);
      delete options.json;
    }

    const res = await this.send(this.baseUrl + path, {
      method: options.method || 'GET',
      headers,
      body: options.body
    });

    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const rawCookie of setCookies) {
      const [pair] = rawCookie.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (!v || rawCookie.toLowerCase().includes('max-age=0')) {
          this.cookies.delete(k);
        } else {
          this.cookies.set(k, v);
        }
      }
    }

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_e) {
      json = null;
    }
    return { status: res.status, headers: res.headers, body: text, json, setCookies };
  }
}

async function signupAndVerify(client, emailSpy, { name, email, password, shopName, upiId, setupToken }) {
  const reg = await client.req('/api/auth/register', {
    method: 'POST',
    json: { name, email, password, shopName, upiId, setupToken, terms: true }
  });
  assert.equal(reg.status, 201);
  const mail = [...emailSpy.sent].reverse().find((m) => m.type === 'VERIFY_EMAIL' && m.to === email);
  assert.ok(mail && mail.token, 'Verification email must contain token');

  const ver = await client.req('/api/auth/verify-email', {
    method: 'POST',
    json: { token: mail.token }
  });
  assert.equal(ver.status, 200);

  const login = await client.req('/api/auth/login', {
    method: 'POST',
    json: { email, password }
  });
  assert.equal(login.status, 200);
  if (setupToken) {
    assert.equal(login.json.requiresTwoFactor,true);
    assert.equal(login.setCookies.length,0);
    const mail = emailSpy.sent.findLast(m=>m.type==='ADMIN_2FA');
    const confirm = await client.req('/api/auth/2fa/verify',{method:'POST',json:{challengeToken:login.json.challengeToken,code:mail.code}});
    assert.equal(confirm.status,200);
    return confirm;
  }
  return login;
}

test('Auth security: email verification, httpOnly cookie, reset password, and rate limits', async () => {
  const srv = await startTestServer();
  try {
    const c = new CookieClient(srv);

    // Reject signup without accepting terms
    const rejectedTerms = await c.req('/api/auth/register', {
      method: 'POST',
      json: {
        name: 'Ananya',
        email: 'ananya@shop.test',
        password: 'Password123!',
        shopName: 'Ananya Crafts',
        terms: false
      }
    });
    assert.equal(rejectedTerms.status, 400);

    const reg = await c.req('/api/auth/register', {
      method: 'POST',
      json: {
        name: 'Ananya',
        email: 'ananya@shop.test',
        password: 'Password123!',
        shopName: 'Ananya Crafts',
        upiId: 'ananya@okicici',
        terms: true
      }
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.requiresVerification, true);

    // Unverified login blocked
    const unverifiedLogin = await c.req('/api/auth/login', {
      method: 'POST',
      json: { email: 'ananya@shop.test', password: 'Password123!' }
    });
    assert.equal(unverifiedLogin.status, 403);
    assert.equal(unverifiedLogin.json.error.code, 'EMAIL_NOT_VERIFIED');

    // Verify email -> login -> check httpOnly cookie & founding user status
    const verifyMail = srv.emailService.sent.find((m) => m.type === 'VERIFY_EMAIL');
    const ver = await c.req('/api/auth/verify-email', {
      method: 'POST',
      json: { token: verifyMail.token }
    });
    assert.equal(ver.status, 200);

    const sessionLogin = await c.req('/api/auth/login', {
      method: 'POST',
      json: { email: 'ananya@shop.test', password: 'Password123!', rememberMe:false }
    });
    assert.equal(sessionLogin.status,200);
    assert.ok(sessionLogin.setCookies.every(sc=>!sc.includes('Max-Age=')));
    await c.req('/api/auth/logout',{method:'POST'});

    const login = await c.req('/api/auth/login', {
      method: 'POST',
      json: { email: 'ananya@shop.test', password: 'Password123!' }
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.isFoundingUser, true);
    assert.equal(login.json.entitlements.planCode, 'FREE_LAUNCH');
    assert.ok(login.setCookies.some((sc) => sc.includes('shopdm_session=') && sc.includes('HttpOnly')));

    // Forgot & reset password
    const forgot = await c.req('/api/auth/forgot-password', {
      method: 'POST',
      json: { email: 'ananya@shop.test' }
    });
    assert.equal(forgot.status, 200);
    const resetMail = srv.emailService.sent.find((m) => m.type === 'RESET_PASSWORD');
    assert.equal(resetMail.to, 'ananya@shop.test');
    assert.match(resetMail.code, /^\d{6}$/);
    const wrongEmailReset = await c.req('/api/auth/reset-password', {
      method: 'POST',
      json: { email: 'different@shop.test', code: resetMail.code, newPassword: 'NewPassword456!' }
    });
    assert.equal(wrongEmailReset.status, 400);
    const wrongCode = resetMail.code === '999999' ? '000000' : '999999';
    for (let i = 0; i < 5; i++) {
      const failedReset = await c.req('/api/auth/reset-password', {
        method: 'POST',
        json: { email: 'ananya@shop.test', code: wrongCode, newPassword: 'NewPassword456!' }
      });
      assert.equal(failedReset.status, 400);
    }
    const lockedReset = await c.req('/api/auth/reset-password', {
      method: 'POST',
      json: { email: 'ananya@shop.test', code: resetMail.code, newPassword: 'NewPassword456!' }
    });
    assert.equal(lockedReset.status, 400);

    const secondForgot = await c.req('/api/auth/forgot-password', {
      method: 'POST',
      json: { email: 'ananya@shop.test' }
    });
    assert.equal(secondForgot.status, 200);
    const currentResetMail = srv.emailService.sent.filter((m) => m.type === 'RESET_PASSWORD').at(-1);
    const resetRes = await c.req('/api/auth/reset-password', {
      method: 'POST',
      json: { email: 'ananya@shop.test', code: currentResetMail.code, newPassword: 'NewPassword456!' }
    });
    assert.equal(resetRes.status, 200);
    assert.equal((await c.req('/api/auth/me')).status,401);
    assert.equal((await c.req('/api/auth/refresh',{method:'POST'})).status,401);

    // Old password rejected, rate limit triggers after 10 attempts in the same 15m window.
    const badClient = new CookieClient(srv);
    for (let i = 0; i < 7; i++) {
      const fail = await badClient.req('/api/auth/login', {
        method: 'POST',
        json: { email: 'ananya@shop.test', password: 'WrongPassword' }
      });
      assert.equal(fail.status, 401);
    }
    const rateLimited = await badClient.req('/api/auth/login', {
      method: 'POST',
      json: { email: 'ananya@shop.test', password: 'NewPassword456!' }
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.json.error.code, 'RATE_LIMITED');
    assert.ok(rateLimited.json.error.details.retryAfterSeconds>0);
  } finally {
    await srv.close();
  }
});

test('Multi-tenant isolation, COD vs Online/UPI rules, CSV export, customers, import & delete account', async () => {
  const srv = await startTestServer();
  try {
    const sellerA = new CookieClient(srv);
    const sellerB = new CookieClient(srv);

    await signupAndVerify(sellerA, srv.emailService, {
      name: 'Seller A',
      email: 'sellera@shop.test',
      password: 'PasswordA123!',
      shopName: 'Studio A',
      upiId: 'studioa@okicici'
    });
    await signupAndVerify(sellerB, srv.emailService, {
      name: 'Seller B',
      email: 'sellerb@shop.test',
      password: 'PasswordB123!',
      shopName: 'Studio B'
    });

    // Online/UPI cannot be Paid without confirmation
    const unconfirmedOnline = await sellerA.req('/api/orders', {
      method: 'POST',
      json: {
        clientOrderId: require('node:crypto').randomUUID(),
        name: 'Kiran',
        phone: '9876543210',
        item: 'Silk Kurti',
        quantity: 1,
        price: 1200,
        paymentType: 'Online/UPI',
        status: 'Paid',
        paymentConfirmed: false
      }
    });
    assert.equal(unconfirmedOnline.status, 400);
    assert.equal(unconfirmedOnline.json.error.code, 'PAYMENT_CONFIRMATION_REQUIRED');

    // Online/UPI succeeds with confirmation
    const onlineOrder = await sellerA.req('/api/orders', {
      method: 'POST',
      json: {
        clientOrderId: require('node:crypto').randomUUID(),
        name: 'Kiran',
        phone: '9876543210',
        item: 'Silk Kurti',
        quantity: 1,
        price: 1200,
        paymentType: 'Online/UPI',
        status: 'Paid',
        paymentConfirmed: true
      }
    });
    assert.equal(onlineOrder.status, 201);
    assert.equal(onlineOrder.json.order.paymentStatus, 'PAID');

    // COD can be Packed while unpaid (codPending=true)
    const codOrder = await sellerA.req('/api/orders', {
      method: 'POST',
      json: {
        clientOrderId: require('node:crypto').randomUUID(),
        name: 'Nisha',
        phone: '9811122233',
        item: 'Bagru Dupatta',
        quantity: 2,
        price: 1600,
        paymentType: 'Cash on delivery',
        status: 'Packed',
        paymentConfirmed: false
      }
    });
    assert.equal(codOrder.status, 201);
    assert.equal(codOrder.json.order.status, 'Packed');
    assert.equal(codOrder.json.order.paymentStatus, 'UNPAID');
    assert.equal(codOrder.json.order.codPending, true);

    // Phase 1 regression: separated payment & fulfilment filtering + dashboard financial accuracy
    const unpaidPacked = await sellerA.req('/api/orders?payment=Unpaid&fulfilment=Packed');
    assert.equal(unpaidPacked.status, 200);
    assert.equal(unpaidPacked.json.orders.length, 1);
    assert.equal(unpaidPacked.json.orders[0].item, 'Bagru Dupatta');

    const codPendingOnly = await sellerA.req('/api/orders?payment=COD%20Pending');
    assert.equal(codPendingOnly.status, 200);
    assert.equal(codPendingOnly.json.orders.length, 1);

    const dashCheck = await sellerA.req('/api/dashboard/stats');
    assert.equal(dashCheck.status, 200);
    assert.equal(dashCheck.json.totalOrders, 2);
    assert.equal(dashCheck.json.totalOrderValue, 2800);
    assert.equal(dashCheck.json.paymentsReceived, 1200);
    assert.equal(dashCheck.json.pendingMoney, 1600);
    assert.equal(dashCheck.json.codPendingAmount, 1600);
    assert.equal(dashCheck.json.deliveredOrders, 0);

    // Tenant Isolation: Seller B CANNOT view, edit, change status, or delete Seller A's orders!
    const aOrderId = onlineOrder.json.order.id;
    assert.equal((await sellerB.req(`/api/orders/${aOrderId}`)).status, 404);
    assert.equal((await sellerB.req('/api/orders/'+aOrderId,{method:'PUT',json:{name:'Ignored'}})).status,404);
    assert.equal((await sellerB.req('/api/orders/not-a-uuid')).status,400);
    assert.equal(
      (await sellerB.req(`/api/orders/${aOrderId}/status`, {
        method: 'PATCH',
        json: { status: 'Delivered', paymentConfirmed: true }
      })).status,
      404
    );
    assert.equal(
      (await sellerB.req(`/api/orders/${aOrderId}`, { method: 'DELETE' })).status,
      404
    );
    assert.equal((await sellerB.req('/api/orders')).json.orders.length, 0);
    assert.equal((await sellerB.req('/api/customers')).json.customers.length, 0);

    // Customers list for Seller A
    const custRes = await sellerA.req('/api/customers');
    assert.equal(custRes.status, 200);
    assert.equal(custRes.json.customers.length, 2);

    // CSV Export for Seller A
    const csvRes = await sellerA.req('/api/orders/export');
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.body.includes('Bagru Dupatta'));
    assert.ok(csvRes.body.includes('Silk Kurti'));

    // Import local orders deduplication
    const imp1 = await sellerA.req('/api/orders/import', {
      method: 'POST',
      json: {
        orders: [
          {
            clientOrderId: 'LEGACY-1',
            name: 'Pooja',
            phone: '9700011122',
            item: 'Jhumka',
            quantity: 1,
            price: 499,
            paymentType: 'Online/UPI',
            status: 'Unpaid'
          }
        ]
      }
    });
    assert.equal(imp1.status, 201);
    assert.equal(imp1.json.importedCount, 1);

    const imp2 = await sellerA.req('/api/orders/import', {
      method: 'POST',
      json: {
        orders: [
          {
            clientOrderId: 'LEGACY-1',
            name: 'Pooja',
            phone: '9700011122',
            item: 'Jhumka',
            quantity: 1,
            price: 499,
            paymentType: 'Online/UPI',
            status: 'Unpaid'
          }
        ]
      }
    });
    assert.equal(imp2.status, 201);
    assert.equal(imp2.json.importedCount, 0);
    assert.equal(imp2.json.skippedDuplicates, 1);

    // Delete Seller A account & verify session cleared
    const del = await sellerA.req('/api/auth/account', {
      method: 'DELETE',
      json: { password: 'PasswordA123!' }
    });
    assert.equal(del.status, 200);
    assert.equal((await sellerA.req('/api/auth/me')).status, 401);
  } finally {
    await srv.close();
  }
});

test('AI text & multipart screenshot extraction, daily cap, and error logging', async () => {
  const srv = await startTestServer();
  try {
    const seller = new CookieClient(srv);
    await signupAndVerify(seller, srv.emailService, {
      name: 'AI Seller',
      email: 'ai@shop.test',
      password: 'PasswordAI1!',
      shopName: 'AI Looms'
    });

    const textRes = await seller.req('/api/ai/extract-text', {
      method: 'POST',
      json: { text: 'Meera Nair 9820112233 Kurta M Qty 2 1850 Mumbai 400050', channel: 'whatsapp' }
    });
    assert.equal(textRes.status, 200);
    assert.equal(textRes.json.extraction.customer_name, 'Meera Nair');

    // Valid PNG multipart upload
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
    ]);
    const form = new FormData();
    form.append('images', new Blob([pngBytes], { type: 'image/png' }), 'chat.png');
    form.append('channel', 'instagram');

    const imgRes = await seller.req('/api/ai/extract-image', {
      method: 'POST',
      body: form
    });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.json.extraction.customer_name, 'Priya Karthik');
    const jobs = await srv.db.query('SELECT extracted_data,confidence_data FROM extraction_jobs');
    assert.equal(jobs.rows.length,2);
    assert.ok(jobs.rows.every(row=>row.extracted_data === null && row.confidence_data === null));
    assert.equal((await seller.req('/api/orders')).json.orders.length,0);

    // Spoofed upload rejected with 400
    const badForm = new FormData();
    badForm.append('images', new Blob([Buffer.from('not-an-image')], { type: 'image/png' }), 'bad.png');
    const badRes = await seller.req('/api/ai/extract-image', { method: 'POST', body: badForm });
    assert.equal(badRes.status, 400);

    // Simulated AI upstream outage returns clean 502 error
    srv.aiExtractor.setFailure(new AppError(502, 'AI_PROVIDER_ERROR', 'Gemini upstream down'));
    const errRes = await seller.req('/api/ai/extract-text', {
      method: 'POST',
      json: { text: 'Order Priya 9876543210', channel: 'auto' }
    });
    assert.equal(errRes.status, 502);
  } finally {
    await srv.close();
  }
});

test('Admin security claim, role enforcement, plan flags, suspension, audit logs & 2FA', async () => {
  const srv = await startTestServer({
    adminEmail: 'boss@shopdm.test',
    adminSetupToken: 'claim-token-7788'
  });

  try {
    const normalUser = new CookieClient(srv);
    await signupAndVerify(normalUser, srv.emailService, {
      name: 'Random Seller',
      email: 'random@shopdm.test',
      password: 'Password123!',
      shopName: 'Random Shop'
    });

    // Random user CANNOT claim admin even with setup token
    const badClaimEmail = await normalUser.req('/api/admin/claim', {
      method: 'POST',
      json: { setupToken: 'claim-token-7788' }
    });
    assert.equal(badClaimEmail.status, 403);
    assert.equal(badClaimEmail.json.error.code, 'FORBIDDEN_ADMIN_EMAIL');

    // Random user gets 403 on all /api/admin endpoints
    assert.equal((await normalUser.req('/api/admin/overview')).status, 403);
    assert.equal((await normalUser.req('/api/admin/users')).status, 403);

    // Configured admin signs up & verifies email, then claims with wrong token (fails) and right token (succeeds)
    const adminClient = new CookieClient(srv);
    const reserved = await adminClient.req('/api/auth/register',{method:'POST',json:{
      name:'Owner',email:'boss@shopdm.test',password:'RegistrationPass123!',shopName:'Owner Studio',terms:true
    }});
    assert.equal(reserved.status,403);
    for (const path of ['settings','logs']) {
      assert.equal((await normalUser.req('/api/admin/'+path,{method:path==='settings'?'PUT':'GET'})).status,403);
    }
    await signupAndVerify(adminClient, srv.emailService, {
      name: 'Owner Admin', setupToken:'claim-token-7788',
      email: 'boss@shopdm.test',
      password: 'AdminPassword123!',
      shopName: 'Headquarters'
    });

    const wrongToken = await adminClient.req('/api/admin/claim', {
      method: 'POST',
      json: { setupToken: 'wrong-token' }
    });
    assert.equal(wrongToken.status, 403);

    const claimOk = await adminClient.req('/api/admin/claim', {
      method: 'POST',
      json: { setupToken: 'claim-token-7788' }
    });
    assert.equal(claimOk.status, 200);
    assert.equal(claimOk.json.role, 'ADMIN');

    // Admin overview & users list
    const overview = await adminClient.req('/api/admin/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.totalUsers, 2);

    const users = await adminClient.req('/api/admin/users');
    const target = users.json.users.find((u) => u.email === 'random@shopdm.test');
    assert.ok(target);

    // Suspend random user -> random user can no longer access API or log in
    const susp = await adminClient.req(`/api/admin/users/${target.id}/action`, {
      method: 'PATCH',
      json: { action: 'suspend' }
    });
    assert.equal(susp.status, 200);
    assert.equal((await normalUser.req('/api/orders')).status, 401);

    // Restore user & switch Free Launch OFF + set banner
    await adminClient.req(`/api/admin/users/${target.id}/action`, {
      method: 'PATCH',
      json: { action: 'restore' }
    });
    await adminClient.req(`/api/admin/users/${target.id}/action`, {
      method: 'PATCH',
      json: { action: 'set_plan', planCode: 'PRO' }
    });

    const settingsUpdate = await adminClient.req('/api/admin/settings', {
      method: 'PUT',
      json: {
        freeLaunchMode: false,
        aiEnabled: true,
        announcementText: 'Diwali dispatch window open!'
      }
    });
    assert.equal(settingsUpdate.status, 200);
    assert.equal((await srv.db.query("SELECT enabled FROM feature_flags WHERE key = 'free_launch_mode'")).rows[0].enabled, false);

    // Check audit logs recorded every admin action
    const logsRes = await adminClient.req('/api/admin/logs');
    assert.equal(logsRes.status, 200);
    const actions = logsRes.json.auditLogs.map((l) => l.action);
    assert.ok(actions.includes('CLAIM_INITIAL_ADMIN'));
    assert.ok(actions.includes('SUSPEND_USER'));
    assert.ok(actions.includes('UPDATE_SYSTEM_SETTINGS'));

    // Mandatory admin verification
    const disable2fa = await adminClient.req('/api/auth/2fa/toggle', {
      method: 'POST',
      json: { enabled: false }
    });
    assert.equal(disable2fa.status, 403);

    const adminRelogin = new CookieClient(srv);
    const step1 = await adminRelogin.req('/api/auth/login', {
      method: 'POST',
      json: { email: 'boss@shopdm.test', password: 'AdminPassword123!' }
    });
    assert.equal(step1.status, 200);
    assert.equal(step1.json.requiresTwoFactor, true);

    const codeMail = [...srv.emailService.sent].reverse().find((m) => m.type === 'ADMIN_2FA');
    const step2 = await adminRelogin.req('/api/auth/2fa/verify', {
      method: 'POST',
      json: { challengeToken: step1.json.challengeToken, code: codeMail.code }
    });
    assert.equal(step2.status, 200);
    assert.equal(step2.json.user.role, 'ADMIN');
    const replay = await adminRelogin.req('/api/auth/2fa/verify',{method:'POST',json:{
      challengeToken:step1.json.challengeToken, code:codeMail.code
    }});
    assert.equal(replay.status,401);
    srv.cfg.adminEmail = 'changed@shopdm.test';
    assert.equal((await adminRelogin.req('/api/admin/overview')).status,401);
  } finally {
    await srv.close();
  }
});

test('Sessions rotate once, reject cross-origin requests and revoke all devices', async () => {
  const srv = await startTestServer({isProduction:true,appUrl:'https://shopdm.test'});
  try {
    const browser = () => {
      const client = new CookieClient(srv);
      const send = client.req.bind(client);
      client.req = (path,opts={})=>send(path,{...opts,headers:{Origin:'https://shopdm.test',...opts.headers}});
      return client;
    };
    const a=browser(), b=browser(), stale=browser();
    const credentials={email:'rotation@shop.test',password:'TestSessionPass123!'};
    const login=await signupAndVerify(a,srv.emailService,{...credentials,name:'Rotation',shopName:'Rotation Studio'});
    assert.equal(login.setCookies.length,2);
    for (const cookie of login.setCookies) {
      for (const flag of ['Secure','HttpOnly','SameSite=Strict']) assert.ok(cookie.includes(flag));
    }
    assert.ok(login.setCookies.some(c=>c.startsWith('shopdm_session=') && c.includes('Max-Age=900')));
    assert.ok(srv.emailService.sent.some(m=>m.type==='LOGIN'));
    stale.cookies = new Map(a.cookies);
    const refresh='/api/auth/refresh';
    const post={method:'POST'};
    assert.equal((await a.req(refresh,{...post,headers:{Origin:'https://other.test'}})).status,403);
    a.cookies.delete('shopdm_session');
    assert.equal((await a.req('/api/auth/me')).status,401);
    assert.equal((await a.req(refresh,post)).status,200);
    assert.notEqual(a.cookies.get('shopdm_refresh'),stale.cookies.get('shopdm_refresh'));
    assert.equal((await stale.req(refresh,post)).status,401);
    assert.equal((await a.req('/api/auth/me')).status,200);
    stale.cookies.set('shopdm_session','invalid');
    assert.equal((await stale.req('/api/auth/me')).status,401);
    assert.equal((await b.req('/api/auth/login',{...post,json:credentials})).status,200);
    assert.equal((await b.req('/api/auth/logout',post)).status,200);
    assert.equal((await a.req('/api/auth/me')).status,401);
    assert.equal((await a.req(refresh,post)).status,401);
  } finally { await srv.close(); }
});

test('Order retries, payment edits, COD collection and verified imports',async()=>{
  const srv=await startTestServer();
  try {
    const seller=new CookieClient(srv);
    await signupAndVerify(seller,srv.emailService,{name:'Parcel Seller',email:'parcel@shop.test',password:'ParcelPass123!',shopName:'Studio'});
    const order={clientOrderId:require('node:crypto').randomUUID(),name:'Priya',phone:'9876543210',item:'black kurti',quantity:1,price:450,address:'Coimbatore'};
    const create=json=>seller.req('/api/orders',{method:'POST',json});
    const staleShop = await seller.req('/api/orders',{method:'POST',headers:{'X-ShopDM-Shop':require('node:crypto').randomUUID()},json:order});
    assert.equal(staleShop.status,409);
    assert.equal(staleShop.json.error.code,'SHOP_CHANGED');
    assert.equal((await create({...order,clientOrderId:undefined})).status,400);
    assert.equal((await create({...order,phone:'98xxxxxx12'})).status,400);
    for(const status of ['Paid','Packed','Delivered']){
      assert.equal((await create({...order,status})).json.error.code,'PAYMENT_CONFIRMATION_REQUIRED');
    }
    const [first,second]=await Promise.all([create(order),create(order)]);
    assert.deepEqual([first.status,second.status].sort(),[200,201]);
    assert.equal(first.json.order.id,second.json.order.id);
    assert.equal((await create({...order,price:470})).status,409);
    assert.equal((await seller.req('/api/orders')).json.orders.length,1);
    const path='/api/orders/'+first.json.order.id;
    const patch=json=>seller.req(path+'/status',{method:'PATCH',json});
    assert.equal((await patch({status:'Delivered'})).status,400);
    assert.equal((await patch({status:'Delivered',paymentConfirmed:true})).json.order.paymentStatus,'PAID');
    const edit=json=>seller.req(path,{method:'PUT',json});
    assert.equal((await edit({...order,price:600,status:'Delivered'})).status,400);
    assert.equal((await edit({...order,price:600,status:'Delivered',paymentConfirmed:true})).json.order.price,600);
    const cod=await create({...order,clientOrderId:require('node:crypto').randomUUID(),paymentType:'Cash on delivery',status:'Delivered'});
    assert.equal(cod.json.order.codPending,true);
    const collected=await seller.req('/api/orders/'+cod.json.order.id+'/status',{method:'PATCH',json:{status:'Paid',paymentConfirmed:true}});
    assert.equal(collected.json.order.status,'Delivered');
    assert.equal(collected.json.order.codPending,false);
    const legacy={...order,clientOrderId:'legacy-paid',status:'Packed'};
    const importOne=paymentConfirmed=>seller.req('/api/orders/import',{method:'POST',json:{orders:[legacy],paymentConfirmed}});
    assert.equal((await importOne(false)).status,400);
    assert.equal((await importOne(true)).json.importedCount,1);
    assert.equal((await importOne(true)).json.skippedDuplicates,1);
    const stats=(await seller.req('/api/dashboard/stats')).json;
    assert.equal(stats.totalOrders,3);
    assert.equal(stats.pendingMoney,0);
    assert.equal((await seller.req('/api/orders?q=kurti&status=Delivered')).json.orders.length,2);
    assert.equal((await seller.req('/api/customers?q=Priya')).json.customers[0].orderCount,3);
    const profileBody = { name: 'Ananya Rao', phone: '9876501299', address: '12 Lake View Road', pincode: '560038' };
    const createdProfile = await seller.req('/api/customers', { method: 'POST', json: profileBody });
    assert.equal(createdProfile.status, 201);
    assert.equal(createdProfile.json.customer.name, profileBody.name);
    assert.equal((await seller.req('/api/customers', { method: 'POST', json: profileBody })).status, 409);
    const profileId = createdProfile.json.customer.id;
    const editedProfile = await seller.req('/api/customers/' + profileId, { method: 'PUT', json: { ...profileBody, name: 'Ananya R.' } });
    assert.equal(editedProfile.status, 200);
    assert.equal(editedProfile.json.customer.name, 'Ananya R.');
    assert.equal((await seller.req('/api/customers')).json.customers.find(c => c.id === profileId).name, 'Ananya R.');
    const shop=await seller.req('/api/shop',{method:'PUT',json:{shopName:'Kurtis',upiId:'parcel@okicici'}});
    assert.equal(shop.status,200);
    assert.equal((await seller.req('/api/shop')).json.shop.upiId,'parcel@okicici');
    assert.equal((await seller.req(path,{method:'DELETE'})).status,200);
    assert.equal((await seller.req(path)).status,404);

    // Phase 4: Server-side pagination + optimistic concurrency on large dataset (65 orders)
    const batch = Array.from({ length: 65 }, (_, idx) => ({
      clientOrderId: `BULK-${idx}`,
      name: `Customer ${idx}`,
      phone: `98${String(10000000 + idx)}`,
      item: `Kurti Set ${idx}`,
      quantity: 1,
      price: 500 + idx,
      status: 'Unpaid',
      paymentType: 'Online/UPI'
    }));
    const bulkRes = await seller.req('/api/orders/import', { method: 'POST', json: { orders: batch } });
    assert.equal(bulkRes.status, 201);

    const page1 = await seller.req('/api/orders?limit=20&offset=0');
    assert.equal(page1.status, 200);
    assert.equal(page1.json.orders.length, 20);
    assert.equal(page1.json.pagination.total, 67);
    assert.equal(page1.json.pagination.hasMore, true);

    const pageLast = await seller.req('/api/orders?limit=20&offset=60');
    assert.equal(pageLast.status, 200);
    assert.equal(pageLast.json.orders.length, 7);
    assert.equal(pageLast.json.pagination.hasMore, false);

    const custPage = await seller.req('/api/customers?limit=10&offset=0');
    assert.equal(custPage.status, 200);
    assert.equal(custPage.json.customers.length, 10);
    assert.equal(custPage.json.pagination.hasMore, true);

    const target = page1.json.orders[0];
    const conflict = await seller.req(`/api/orders/${target.id}/status`, {
      method: 'PATCH',
      json: { status: 'Paid', paymentConfirmed: true, expectedUpdatedAt: target.updatedAt - 5000 }
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'ORDER_CONFLICT');
  } finally {await srv.close();}
});

test('Hosted maintenance cleanup endpoint requires admin or cleanup token', async () => {
  const srv = await startTestServer({ adminSetupToken: 'cleanup-secret-token-888' });
  try {
    const anon = new CookieClient(srv);
    assert.equal((await anon.req('/api/admin/cleanup', { method: 'POST' })).status, 401);
    const badTok = await anon.req('/api/admin/cleanup', {
      method: 'POST',
      headers: { 'X-Cleanup-Token': 'wrong' }
    });
    assert.equal(badTok.status, 401);

    const okTok = await anon.req('/api/admin/cleanup', {
      method: 'POST',
      headers: { 'X-Cleanup-Token': 'cleanup-secret-token-888' }
    });
    assert.equal(okTok.status, 200);
    assert.equal(okTok.json.ok, true);
  } finally {
    await srv.close();
  }
});

test('SMS account phone supports signup verification, password recovery, settings verification, and SMS 2FA', async () => {
  const smsService = createTestSmsSpy();
  const srv = await startTestServer({ msg91AuthKey: 'fake-msg91-key', msg91OtpTemplateId: 'test-template' }, { smsService });
  try {
    const c = new CookieClient(srv);
    const email = 'phone-owner@example.test';
    const phone = '9876543210';
    const signup = await c.req('/api/auth/register', { method: 'POST', json: {
      name: 'Phone Owner', email, password: 'InitialPassword123!', shopName: 'Phone Shop', terms: true,
      phone: '+91 98765 43210', phoneConsent: true
    } });
    assert.equal(signup.status, 201);
    assert.equal(signup.json.smsSent, true);
    assert.equal(smsService.sent[0].phone, phone);
    const stored = await srv.db.query('SELECT id, phone_data, phone_verified, email_verified FROM users WHERE email = $1', [email]);
    assert.equal(stored.rows[0].phone_data.includes(phone), false);
    assert.equal(stored.rows[0].phone_verified, false);

    const phoneVerified = await c.req('/api/auth/phone/signup/verify', { method: 'POST', json: { email, code: '123456' } });
    assert.equal(phoneVerified.status, 200);
    assert.equal(phoneVerified.json.emailVerified, false);
    const verifyMail = srv.emailService.sent.findLast(entry => entry.type === 'VERIFY_EMAIL' && entry.to === email);
    assert.ok(verifyMail?.token);
    assert.equal((await c.req('/api/auth/verify-email', { method: 'POST', json: { token: verifyMail.token } })).status, 200);

    assert.equal((await c.req('/api/auth/forgot-password', { method: 'POST', json: { email, channel: 'SMS' } })).status, 200);
    assert.equal(smsService.sent.length, 2);
    assert.equal((await c.req('/api/auth/reset-password', { method: 'POST', json: {
      email, channel: 'SMS', code: '123456', newPassword: 'UpdatedPassword123!'
    } })).status, 200);
    assert.equal((await c.req('/api/auth/login', { method: 'POST', json: { email, password: 'InitialPassword123!' } })).status, 401);
    assert.equal((await c.req('/api/auth/login', { method: 'POST', json: { email, password: 'UpdatedPassword123!' } })).status, 200);

    const changedPhone = await c.req('/api/auth/phone', { method: 'POST', json: { phone: '+91 98765 43211' } });
    assert.equal(changedPhone.status, 200);
    assert.equal(changedPhone.json.phoneVerified, false);
    assert.equal((await c.req('/api/auth/phone/verify', { method: 'POST', json: { code: '123456' } })).status, 200);
    const me = await c.req('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.user.phone, '9876543211');
    assert.equal(me.json.user.phoneVerified, true);
    assert.equal(Object.hasOwn(me.json.user, 'phoneData'), false);

    const enabled = await c.req('/api/auth/2fa/toggle', { method: 'POST', json: { enabled: true, method: 'SMS' } });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json.signInAgain, true);
    const challenge = await c.req('/api/auth/login', { method: 'POST', json: { email, password: 'UpdatedPassword123!' } });
    assert.equal(challenge.status, 200);
    assert.equal(challenge.json.requiresTwoFactor, true);
    assert.equal(challenge.json.twoFactorMethod, 'SMS');
    const confirmed = await c.req('/api/auth/2fa/verify', { method: 'POST', json: {
      challengeToken: challenge.json.challengeToken, code: '123456'
    } });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.user.twoFactorMethod, 'SMS');
    assert.equal((await c.req('/api/auth/logout', { method: 'POST' })).status, 200);
    assert.equal((await c.req('/api/auth/me')).status, 401);
  } finally {
    await srv.close();
  }
});
