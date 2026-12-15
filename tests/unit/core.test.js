const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createTestPgDb } = require('../helpers/pgMemDb');
const {
  normalizeIndianPhone,
  extractPincode,
  toDbStatuses,
  toUiStatus,
  escapeCsvCell,
  orderCreateSchema,
  resetPasswordSchema
} = require('../../lib/validation');
const { getUserEntitlements, assertCanCreateOrder, assertCanRunAi } = require('../../lib/plans');
const { normalizeExtractionResult, createAiExtractor } = require('../../lib/ai');
const { parseMultipartImages, detectImageMimeFromMagicBytes } = require('../../lib/multipart');
const { createEmailService } = require('../../lib/email');
const { parseSentryDsn, reportToSentry } = require('../../lib/audit');
const { runMaintenanceCleanup } = require('../../lib/cleanup');

function loadParseChatTextFromFrontend() {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const start = html.indexOf('function parseChatText(text)');
  assert.ok(start !== -1, 'parseChatText must exist in index.html');
  // Find matching closing brace of parseChatText cleanly
  let depth = 0;
  let started = false;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    if (html[i] === '{') {
      depth += 1;
      started = true;
    } else if (html[i] === '}') {
      depth -= 1;
      if (started && depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, 'parseChatText closing brace not found');
  const fnSource = html.slice(start, end);
  const ctx = {
    normalizePhoneDigits(raw) {
      return String(raw || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    }
  };
  vm.runInNewContext(`${fnSource}; this.parseChatText = parseChatText;`, ctx);
  return ctx.parseChatText;
}

test('Validation helpers handle Indian phones, PIN codes, COD rules, and CSV escaping', () => {
  assert.equal(resetPasswordSchema.safeParse({ email: 'a@b.test', code: '001234', newPassword: 'NewPassword123!' }).success, true);
  assert.equal(resetPasswordSchema.safeParse({ email: 'a@b.test', code: '12345', newPassword: 'NewPassword123!' }).success, false);
  assert.equal(normalizeIndianPhone('+91 98765-43210'), '9876543210');
  assert.equal(normalizeIndianPhone('09876543210'), '9876543210');
  assert.equal(normalizeIndianPhone('12345'), '12345');
  assert.equal(extractPincode('Indiranagar, Bengaluru 560038'), '560038');

  // Online/UPI rules
  assert.deepEqual(toDbStatuses('Unpaid', 'ONLINE_UPI', 'UNPAID'), { paymentStatus: 'UNPAID', deliveryStatus: 'PENDING' });
  assert.deepEqual(toDbStatuses('Packed', 'ONLINE_UPI', 'UNPAID'), { paymentStatus: 'PAID', deliveryStatus: 'PACKED' });
  assert.equal(toUiStatus('PAID', 'PACKED'), 'Packed');

  // COD rules: Packed & Delivered keep UNPAID unless explicitly Marked Paid
  assert.deepEqual(toDbStatuses('Packed', 'COD', 'UNPAID'), { paymentStatus: 'UNPAID', deliveryStatus: 'PACKED' });
  assert.deepEqual(toDbStatuses('Delivered', 'COD', 'UNPAID'), { paymentStatus: 'UNPAID', deliveryStatus: 'DELIVERED' });
  assert.deepEqual(toDbStatuses('Paid', 'COD', 'UNPAID'), { paymentStatus: 'PAID', deliveryStatus: 'PENDING' });

  // CSV formula neutralization
  assert.equal(escapeCsvCell('=cmd()'), `'=cmd()`);
  assert.equal(escapeCsvCell('Ananya, Verma'), '"Ananya, Verma"');

  const parsed = orderCreateSchema.parse({
    clientOrderId: require('node:crypto').randomUUID(),
    name: 'Ananya Verma',
    phone: '+91 98765 43210',
    item: 'Pastel Kurti',
    size: 'M',
    quantity: '2',
    price: '1499',
    paymentType: 'Cash on delivery',
    status: 'Packed'
  });
  assert.equal(parsed.phone, '9876543210');
  assert.equal(parsed.paymentType, 'Cash on delivery');
});

test('Frontend parseChatText parses unlabeled, labeled, and 5 real DM formats', () => {
  const parseChatText = loadParseChatTextFromFrontend();

  const msg1 = parseChatText('Priya 9876543212 black kurti M 450 Coimbatore');
  assert.equal(msg1.name, 'Priya');
  assert.equal(msg1.phone, '9876543212');
  assert.match(msg1.item.toLowerCase(), /black kurti/);
  assert.equal(msg1.size, 'M');
  assert.equal(msg1.price, '450');
  assert.match(msg1.address, /Coimbatore/);

  const msg2 = parseChatText("Name: Meera Nair\nPhone: +91 9820112233\nItem: Cotton Kurta, Size L, Qty 2\nPrice: Rs. 1,850\nAddress: Bandra West, Mumbai 400050\nCash on delivery");
  assert.equal(msg2.name, 'Meera Nair');
  assert.equal(msg2.phone, '9820112233');
  assert.equal(msg2.size, 'L');
  assert.equal(msg2.quantity, '2');
  assert.equal(msg2.price, '1850');
  assert.equal(msg2.pincode, '400050');
  assert.equal(msg2.paymentType, 'Cash on delivery');

  const msg3 = parseChatText('Hi I am Deepa, mobile 9765432109 want Linen Saree rs 2100 pin 600001');
  assert.equal(msg3.name, 'Deepa');
  assert.equal(msg3.phone, '9765432109');
  assert.equal(msg3.pincode, '600001');

  const msg4 = parseChatText('Riya 9811223344 Jhumka Set qty 3 ₹899 cod Pune 411038');
  assert.equal(msg4.phone, '9811223344');
  assert.equal(msg4.paymentType, 'Cash on delivery');

  const msg5 = parseChatText('Just checking availability');
  assert.equal(msg5.phone, '');
});

test('AI normalization never invents missing fields and flags nulls honestly', () => {
  const normalized = normalizeExtractionResult({
    customer_name: 'Kavya',
    phone: '+91 9988776655',
    product: 'Linen Saree',
    size: null,
    quantity: 1,
    total_price: null,
    address: 'Kochi 682036',
    pincode: null,
    payment_status: 'unknown',
    confidence: { customer_name: 1.5, phone: 0.99 }
  }, 'Kavya saree Kochi 682036');

  assert.equal(normalized.customer_name, 'Kavya');
  assert.equal(normalized.phone, '9988776655');
  assert.equal(normalized.total_price, null);
  assert.equal(normalized.pincode, '682036');
  assert.equal(normalized.confidence.customer_name, 1);
  assert.ok(normalized.missing_fields.includes('total_price'));
});

test('Multipart parser validates magic bytes and rejects fake image files', async () => {
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  assert.equal(detectImageMimeFromMagicBytes(validPng), 'image/png');
  assert.equal(detectImageMimeFromMagicBytes(Buffer.from('not really a png')), null);

  const boundary = '----ShopDmBoundaryTest';
  const spoofBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="images"; filename="fake.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from('<html>not a real image</html>'),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);

  await assert.rejects(
    parseMultipartImages({
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      rawBody: spoofBody
    }),
    (err) => err.code === 'INVALID_IMAGE_FILE'
  );
});

test('Plans & feature flags: Free Launch removes order cap while Free starter enforces 20-order cap', async () => {
  const db = await createTestPgDb();
  const userId = '11111111-1111-4111-8111-111111111111';
  const shopId = '22222222-2222-4222-8222-222222222222';

  await db.query(
    `INSERT INTO users (id, name, email, password_hash, email_verified, role, status, plan_code, is_founding_user)
     VALUES ($1, 'Sita', 'sita@example.test', 'hash', TRUE, 'USER', 'ACTIVE', 'FREE', TRUE)`,
    [userId]
  );
  await db.query(
    `INSERT INTO shops (id, user_id, shop_name, upi_id) VALUES ($1, $2, 'Sita Looms', 'sita@okaxis')`,
    [shopId, userId]
  );

  // Under Free Launch ON, even a FREE user gets unlimited orders and hideUpgrades=true
  let ent = await getUserEntitlements(db, userId, shopId);
  assert.equal(ent.freeLaunchMode, true);
  assert.equal(ent.hideUpgrades, true);
  assert.equal(ent.monthlyOrderLimit, null);
  assert.equal(ent.canCreateOrder, true);

  // Add 20 orders in the current month
  for (let i = 0; i < 20; i++) {
    await db.query(
      `INSERT INTO orders (id, shop_id, order_code, customer_name, phone, product_name, quantity, total_price)
       VALUES ($1, $2, $3, 'Buyer', '9876543210', 'Kurti', 1, 500)`,
      [`33333333-3333-4333-8333-${String(i).padStart(12, '0')}`, shopId, `ORD-${i}`]
    );
  }

  // Still allowed while Free Launch ON
  await assertCanCreateOrder(db, userId, shopId, 1);

  // Switch Free Launch OFF -> FREE plan enforces 20-order cap!
  await db.query("UPDATE feature_flags SET enabled = FALSE WHERE key = 'free_launch_mode'");
  ent = await getUserEntitlements(db, userId, shopId);
  assert.equal(ent.freeLaunchMode, false);
  assert.equal(ent.hideUpgrades, false);
  assert.equal(ent.monthlyOrderLimit, 20);
  assert.equal(ent.canCreateOrder, false);

  await assert.rejects(
    assertCanCreateOrder(db, userId, shopId, 1),
    (err) => err.code === 'PLAN_LIMIT_REACHED'
  );

  // AI kill switch blocks AI
  await db.query("UPDATE feature_flags SET enabled = FALSE WHERE key = 'ai_enabled'");
  await assert.rejects(
    assertCanRunAi(db, userId, shopId),
    (err) => err.code === 'AI_DISABLED'
  );
});

test('unlabeled chat with a masked phone keeps the order editable and requires the full number',()=>{
  const source='Priya 98xxxxxx12 black kurti M 450 Coimbatore';
  const parsed=loadParseChatTextFromFrontend()(source);
  assert.equal(parsed.name,'Priya');
  assert.equal(parsed.phone,'98xxxxxx12');
  assert.equal(parsed.item,'black kurti');
  assert.equal(parsed.size,'M');
  assert.equal(parsed.price,'450');
  assert.equal(parsed.address,'Coimbatore');
  const result=normalizeExtractionResult({phone:'9876543212'},source);
  assert.equal(result.phone,null);
  assert.ok(result.missing_fields.includes('phone'));
});

test('Brevo email client handles verification/reset/2FA/alerts and wraps delivery/network failures cleanly', async (t) => {
  const cfg = { emailApiKey: 'test-brevo', emailFrom: 'noreply@shopdm.test', emailFromName: 'ShopDM' };
  const calls = [];
  const acceptedLogs = [];
  const warningLogs = [];
  t.mock.method(console, 'info', line => acceptedLogs.push(JSON.parse(line)));
  t.mock.method(console, 'warn', line => warningLogs.push(String(line)));
  const okClient = createEmailService({
    fetchImpl: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 201 };
    }
  });
  await okClient.sendVerificationEmail({ to: 'a@b.test', toName: 'A', token: 'tok123', cfg });
  await okClient.sendPasswordResetEmail({ to: 'a@b.test', toName: 'A', code: '123456', cfg });
  await okClient.sendAdminTwoFactorCode({ to: 'a@b.test', toName: 'A', code: '654321', cfg });
  await okClient.sendLoginAlert({ to: 'a@b.test', toName: 'A', cfg });
  assert.equal(calls.length, 4);
  assert.equal(calls[1].body.to[0].email, 'a@b.test');
  assert.match(calls[1].body.textContent, /6-digit ShopDM password reset code is: 123456/);
  assert.deepEqual(acceptedLogs, Array(4).fill({ event:'email_provider_accepted', status:201 }));

  const errClient = createEmailService({
    fetchImpl: async () => ({ ok: false, status: 500 })
  });
  await assert.rejects(
    errClient.sendVerificationEmail({ to: 'a@b.test', toName: 'A', token: 'tok', cfg }),
    (err) => err.code === 'EMAIL_PROVIDER_ERROR' && err.statusCode === 502
  );

  const netErrClient = createEmailService({
    fetchImpl: async () => { throw new Error('network timeout'); }
  });
  await assert.rejects(
    netErrClient.sendPasswordResetEmail({ to: 'a@b.test', toName: 'A', code: '123456', cfg }),
    (err) => err.code === 'EMAIL_PROVIDER_ERROR' && err.statusCode === 502
  );
  const rejectedClient = createEmailService({
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ code: 'unauthorized', message: 'Unrecognised IP address 203.0.113.9 for a@b.test api-key fake-brevo-secret' })
    })
  });
  await assert.rejects(
    rejectedClient.sendVerificationEmail({ to: 'a@b.test', toName: 'A', token: 'verification-token-secret', cfg }),
    err => err.code === 'EMAIL_PROVIDER_ERROR' && err.statusCode === 502 && err.message === "We couldn't send the email. Try again in a minute."
  );
  const log = warningLogs.join('\n');
  assert.match(log, /"status":403/);
  assert.match(log, /unrecognised IP address/i);
  assert.doesNotMatch(log, /fake-brevo-secret|a@b\.test|verification-token-secret|203\.0\.113\.9/);

  const missingKeyClient = createEmailService();
  await assert.rejects(
    missingKeyClient.sendVerificationEmail({ to:'a@b.test', token:'not-logged', cfg:{...cfg,emailApiKey:''} }),
    err => err.code === 'EMAIL_NOT_CONFIGURED' && err.message === "We couldn't send the email. Try again in a minute."
  );
  assert.match(warningLogs.join('\n'), /email_not_configured/);
  assert.doesNotMatch(warningLogs.join('\n'), /not-logged|test-brevo|a@b\.test/);
});

test('Gemini extractor handles Tamil/English dark-mode chat, delivery_instructions, quota 429, malformed JSON, and outages', async () => {
  const cfg = { geminiApiKey: 'gk-test', geminiTextModel: 'gemini-2.5-flash', geminiVisionModel: 'gemini-2.5-flash' };
  const okAi = createAiExtractor({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  customer_name: 'Kalaivani',
                  phone: '9840123456',
                  product: 'Kanchipuram Cotton Kurti',
                  size: 'L',
                  quantity: 2,
                  total_price: 2200,
                  address: 'Anna Nagar, Chennai 600040',
                  pincode: '600040',
                  delivery_instructions: 'Evening 6pm apram call pannunga',
                  payment_type: 'Cash on delivery',
                  payment_status: 'unpaid',
                  confidence: { customer_name: 0.94, phone: 0.98 }
                })
              }]
            }
          }]
        };
      }
    })
  });
  const res = await okAi.extractFromText({ text: 'கலைவாணி 9840123456 evening 6pm apram call pannunga COD', cfg });
  assert.equal(res.customer_name, 'Kalaivani');
  assert.equal(res.delivery_instructions, 'Evening 6pm apram call pannunga');
  assert.equal(res.payment_type, 'Cash on delivery');

  const quotaAi = createAiExtractor({ fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(quotaAi.extractFromText({ text: 'test msg', cfg }), (e) => e.code === 'AI_BUSY' && e.statusCode === 503);

  const badJsonAi = createAiExtractor({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { candidates: [{ content: { parts: [{ text: '{truncated json' }] } }] }; }
    })
  });
  await assert.rejects(badJsonAi.extractFromText({ text: 'test msg', cfg }), (e) => e.code === 'AI_PARSE_ERROR' && e.statusCode === 502);

  const netAi = createAiExtractor({ fetchImpl: async () => { throw new Error('timeout'); } });
  await assert.rejects(netAi.extractFromImages({ images: [{ mimeType: 'image/png', base64: 'AA==' }], cfg }), (e) => e.code === 'AI_UNAVAILABLE');
});

test('Sentry DSN parser and maintenance cleanup remove expired tokens, sessions, limits, logs, and stale jobs', async () => {
  assert.deepEqual(
    parseSentryDsn('https://abc123@o456.ingest.sentry.io/789'),
    {
      envelopeUrl: 'https://o456.ingest.sentry.io/api/789/envelope/',
      authHeader: 'Sentry sentry_version=7, sentry_key=abc123, sentry_client=shopdm-serverless/2.0'
    }
  );
  const sent = [];
  const ok = await reportToSentry(
    { sentryDsn: 'https://abc123@o456.ingest.sentry.io/789', nodeEnv: 'staging' },
    new Error('db fail'),
    {
      endpoint: 'handleOrders',
      errorCode: 'INTERNAL_ERROR',
      fetchImpl: async (url, opts) => { sent.push({ url, body: opts.body }); return { ok: true }; }
    }
  );
  assert.equal(ok, true);
  assert.match(sent[0].body, /handleOrders/);

  const db = await createTestPgDb();
  const uid = '11111111-1111-4111-8111-111111111112';
  const sid = '22222222-2222-4222-8222-222222222223';
  await db.query(
    `INSERT INTO users (id, name, email, password_hash, email_verified) VALUES ($1, 'Clean', 'clean@example.test', 'h', TRUE)`,
    [uid]
  );
  await db.query(`INSERT INTO shops (id, user_id, shop_name) VALUES ($1, $2, 'Clean Shop')`, [sid, uid]);
  await db.query(
    `INSERT INTO auth_sessions (id, user_id, refresh_hash, mfa, expires_at) VALUES ($1, $2, 'expired-hash', FALSE, $3)`,
    ['44444444-4444-4444-8444-444444444444', uid, new Date(Date.now() - 60000)]
  );
  await db.query(
    `INSERT INTO email_tokens (id, user_id, token_type, token_hash, expires_at) VALUES ($1, $2, 'VERIFY_EMAIL', 'expired-tok', $3)`,
    ['55555555-5555-4555-8555-555555555555', uid, new Date(Date.now() - 60000)]
  );
  await db.query(`INSERT INTO rate_limits (key, count, window_start) VALUES ('old:key', 2, $1)`, [new Date(Date.now() - 2 * 86400000)]);
  await db.query(`INSERT INTO error_logs (id, endpoint, error_code, message, created_at) VALUES ($1, 'e', 'ERR', 'old', $2)`, ['66666666-6666-4666-8666-666666666666', new Date(Date.now() - 40 * 86400000)]);
  await db.query(`INSERT INTO extraction_jobs (id, shop_id, source_type, extraction_status, created_at) VALUES ($1, $2, 'IMAGE', 'PENDING', $3)`, ['77777777-7777-4777-8777-777777777777', sid, new Date(Date.now() - 20 * 60000)]);

  const cleaned = await runMaintenanceCleanup(db);
  assert.equal(cleaned.deletedSessions, 1);
  assert.equal(cleaned.deletedTokens, 1);
  assert.equal(cleaned.deletedRateLimits, 1);
  assert.equal(cleaned.deletedErrorLogs, 1);
  assert.equal(cleaned.expiredJobs, 1);
});
