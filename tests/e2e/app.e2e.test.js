const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { createLocalDevServer } = require('../../dev-server');
const { AppError } = require('../../lib/errors');
const {
  createTestPgDb,
  createTestConfig,
  createTestEmailSpy,
  createTestAiSpy
} = require('../helpers/pgMemDb');

async function startE2eServer() {
  const db = await createTestPgDb();
  const cfg = createTestConfig({
    adminEmail: 'boss@shopdm.test',
    adminSetupToken: 'claim-e2e-token-555'
  });
  const emailService = createTestEmailSpy();
  const aiExtractor = createTestAiSpy();

  const server = createLocalDevServer({
    db,
    getConfig: () => cfg,
    emailService,
    aiExtractor
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    db,
    cfg,
    emailService,
    aiExtractor,
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('Local seller signs up, stays signed in, logs out and signs back in without a mailbox', async () => {
  const srv = await startE2eServer();
  Object.assign(srv.cfg, {localMail:true,databaseUrl:'',emailApiKey:'',geminiApiKey:''});
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({viewport:{width:360,height:780},reducedMotion:'reduce'});
    await page.goto(srv.baseUrl+'/?intro=1',{waitUntil:'domcontentloaded'});
    if(await page.locator('#introSkipBtn').isVisible()) {
      await page.click('#introSkipBtn').catch(() => {});
    }
    await page.locator('#introOverlay').waitFor({ state: 'hidden', timeout: 5000 }).catch(async () => {
      await page.keyboard.press('Escape');
      await page.locator('#introOverlay').waitFor({ state: 'hidden', timeout: 5000 });
    });
    await page.locator('#authModal.open').waitFor();
    await page.click('#authTabRegister');
    await page.fill('#authName','Local Seller');
    await page.fill('#authEmail','local@example.test');
    await page.fill('#authPassword','LocalPass123');
    await page.check('#authTerms');
    await page.click('#authShow');
    assert.equal(await page.getAttribute('#authPassword','type'),'text');
    await page.click('#authSubmitBtn');
    await page.locator('#authModal').waitFor({state:'hidden'});
    assert.equal(srv.emailService.sent.length,0);
    await page.click('.floating-pill-nav [data-screen="add"]');
    const data = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width=760; canvas.height=260;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='white'; ctx.fillRect(0,0,760,260);
      ctx.fillStyle='black'; ctx.font='36px Arial';
      ['Name: Priya','Phone: 9876543212','Item: Cotton Kurti','Price: 450'].forEach((t,i)=>ctx.fillText(t,30,55+i*52));
      return canvas.toDataURL().split(',')[1];
    });
    await page.setInputFiles('#screenshotInput',{name:'order.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')});
    await page.click('#extractImageBtn');
    await page.waitForFunction(()=>!document.querySelector('#extractImageBtn').disabled,null,{timeout:70000});
    assert.match(await page.inputValue('#chatPasteInput'),/9876543212/);
    assert.equal(await page.inputValue('#orderPhone'),'9876543212');
    assert.equal(srv.aiExtractor.calls.length,0);
    assert.equal(await page.inputValue('#screenshotInput'),'');
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#headerAccountText').filter({hasText:'FOUNDING'}).waitFor();
    await page.click('#headerAccountBtn');
    await page.click('#logoutBtn');
    await page.waitForFunction(()=>document.querySelector('#headerAccountText').textContent === 'SIGN IN');
    await page.locator('#authModal.open').waitFor();
    await page.fill('#authEmail','local@example.test');
    await page.fill('#authPassword','incorrect');
    await page.click('#authSubmitBtn');
    await page.locator('#authErrorBox').filter({hasText:'Email or password is wrong'}).waitFor();
    await page.fill('#authPassword','LocalPass123');
    await page.press('#authPassword','Enter');
    await page.locator('#authModal').waitFor({state:'hidden'});
    assert.equal((await page.request.get(srv.baseUrl+'/api/auth/me')).status(),200);
  } finally {
    await browser?.close();
    await srv.close();
  }
});

async function launchBrowser() {
  const bundled = require('node:fs').existsSync(chromium.executablePath());
  return chromium.launch({ ...(bundled ? {} : {channel:'msedge'}), headless:true, timeout:15000 });
}

test('Playwright E2E: Mobile/Desktop layout, intro skip, image fallback, signup, migration, AI order flow, COD vs UPI, CSV & Admin', async () => {
  const srv = await startE2eServer();
  const browser = await launchBrowser().catch(async error => { await srv.close(); throw error; });

  try {
    // 1. Mobile 360px: intro skip, zero horizontal overflow, legal & PWA assets, image fallback
    const ctx = await browser.newContext({ viewport: { width: 360, height: 780 } });
    const page = await ctx.newPage();

    // Seed pre-existing Phase 1 localStorage order BEFORE initial load to verify first-login migration
    await page.addInitScript(() => {
      if (!window.__seededLegacy && !localStorage.getItem('shopdm_e2e_seeded')) {
        localStorage.setItem('shopdm_e2e_seeded', '1');
        localStorage.setItem('shopdm_state_v1', JSON.stringify({
          orders: [
            {
              id: 'ORD-OLD1',
              name: 'Rekha Sharma',
              phone: '9845011223',
              item: 'Block Print Dupatta',
              size: 'Free',
              quantity: 1,
              price: 750,
              address: 'Jayanagar, Bengaluru 560011',
              pincode: '560011',
              paymentType: 'Online/UPI',
              status: 'Unpaid',
              createdDate: '2026-12-10',
              createdAt: 1733800000000
            }
          ],
          settings: { shopName: 'Legacy Looms', upiId: 'legacy@okicici' },
          plan: 'free',
          usage: { month: '2026-12', count: 1 }
        }));
      }
    });

    // Block hero.jpg intentionally to test onerror SVG fallback
    await page.route('**/images/hero.jpg', (route) => route.abort());

    await page.goto(srv.baseUrl + '/?intro=1', { waitUntil: 'domcontentloaded' });

    // Skip intro overlay if shown
    if (await page.locator('#introSkipBtn').isVisible()) {
      await page.click('#introSkipBtn').catch(() => {});
    }
    await page.locator('#introOverlay').waitFor({ state: 'hidden', timeout: 5000 }).catch(async () => {
      await page.keyboard.press('Escape');
      await page.locator('#introOverlay').waitFor({ state: 'hidden', timeout: 5000 });
    });
    await page.locator('#authModal.open').waitFor();

    // Verify no horizontal overflow at 360px
    const overflow360 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(overflow360, true, 'Mobile 360px layout must have zero horizontal overflow');

    // Verify broken hero.jpg triggers inline SVG data URI fallback
    const heroFallbackApplied = await page.evaluate(() => {
      const img = document.querySelector('img[data-fallback-label="PARCEL DESK"]');
      return img ? img.src.startsWith('data:image/svg+xml') : false;
    });
    assert.equal(heroFallbackApplied, true, 'Missing studio image must fall back to inline SVG data URI');

    // Verify no sample-data or ₹149 upgrade gate visible under Free Launch
    assert.equal(await page.locator('#loadSampleBtn').count(), 0);
    assert.equal(await page.locator('#fillSampleChatBtn').count(), 0);
    assert.equal(await page.locator('#upgradeGate').isVisible(), false);

    // 2. Sign up as a seller + verify via emailed token + log in + migrate localStorage
    await page.click('#authTabRegister');
    await page.fill('#authName', 'Meera Seller');
    await page.fill('#authEmail', 'meera@seller.test');
    await page.fill('#authPassword', 'SellerPass123!');
    await page.check('#authTerms');
    await page.fill('#authShopName', 'Meera Textiles');
    await page.fill('#authUpiId', 'meera@okicici');
    await page.click('#authSubmitBtn');

    await page.waitForSelector('#authInfoBox:not(.hidden)');
    const verifyMail = srv.emailService.sent.find((m) => m.to === 'meera@seller.test' && m.type === 'VERIFY_EMAIL');
    assert.ok(verifyMail && verifyMail.token);
    assert.equal(await page.locator('#authVerifyArt').isVisible(),true);
    await page.click('#authResendVerifyBtn');
    assert.equal(await page.locator('#authResendVerifyBtn').isDisabled(),true);
    assert.match(await page.locator('#authResendVerifyBtn').innerText(),/Resend in 60s/);

    // Legacy email fragments are stripped from the address bar and handed to the existing verification API.
    await page.goto(`${srv.baseUrl}/#verifyToken=${encodeURIComponent(verifyMail.token)}`, { waitUntil: 'domcontentloaded' });
    await page.locator('#authModal.open').waitFor();
    await page.waitForFunction(()=>window.location.hash==='');
    assert.equal(new URL(page.url()).hash,'');
    await page.fill('#authEmail','meera@seller.test');
    await page.click('#authSubmitBtn');
    await page.locator('#authInfoBox').filter({hasText:'Email verified'}).waitFor();
    await page.fill('#authEmail', 'meera@seller.test');
    await page.fill('#authPassword', 'SellerPass123!');
    await page.click('#authSubmitBtn');

    // Migration banner appears with 1 legacy order -> click Import to Account
    await page.waitForSelector('#migrationBanner:not(.hidden)');
    await page.click('#importLocalOrdersBtn');
    await page.waitForSelector('#migrationBanner', {state:'hidden'});

    // Legacy localStorage orders must now be cleared only after server import succeeded
    const remainingLocalOrders = await page.evaluate(() => localStorage.getItem('shopdm_state_v1'));
    assert.equal(remainingLocalOrders, null);

    // Settings shows FOUNDING USER badge & 0/25 daily AI
    await page.click('.floating-pill-nav [data-screen="settings"]');
    await page.waitForSelector('#screen-settings.active');
    const foundingBadgeText = await page.locator('#accountBadgesRow').innerText();
    assert.match(foundingBadgeText, /FOUNDING USER/i);

    // 3. Add Order via Gemini Read chat + verify Online/UPI prompt Cancel reset + Paid confirmation
    await page.click('.floating-pill-nav [data-screen="add"]');
    await page.waitForSelector('#screen-add.active');

    await page.fill('#chatPasteInput', 'Hi I am Meera Nair 9820112233 Cotton Kurta M Qty 2 Rs 1850 Mumbai 400050');
    await page.click('#readChatBtn');
    await page.waitForSelector('#aiReviewPanel.visible');
    await page.waitForTimeout(600); // wait for GSAP/field stagger
    assert.equal(await page.inputValue('#orderName'), 'Meera Nair');
    assert.equal(await page.inputValue('#orderPaymentType'), 'Online/UPI');

    await page.click('#addOrderForm button[type="submit"]');
    await page.waitForSelector('#screen-orders.active');
    assert.match(await page.locator('#ordersListContainer').innerText(), /Meera Nair/);

    // Try changing Online/UPI order to Paid -> click Cancel -> dropdown MUST revert to Unpaid!
    const statusSel = page.locator('#ordersListContainer .parcel-tag[data-order-id] .status-select').first();
    await statusSel.selectOption('Paid');
    await page.waitForSelector('#confirmModal.open');
    await page.click('#confirmCancelBtn');
    assert.equal(await statusSel.inputValue(), 'Unpaid');

    // Confirm Paid -> click Yes, Received -> stamp becomes PAID
    await statusSel.selectOption('Paid');
    await page.waitForSelector('#confirmModal.open');
    const paid = page.waitForResponse(r => r.url().endsWith('/status') && r.request().method() === 'PATCH');
    await page.click('#confirmOkBtn');
    assert.equal((await paid).status(),200);
    assert.equal(await statusSel.inputValue(), 'Paid');

    const download = page.waitForEvent('download');
    await page.click('#exportCsvBtn');
    const csv = await download;
    assert.equal(csv.suggestedFilename(),'shopdm-orders.csv');
    assert.match(await require('node:fs/promises').readFile(await csv.path(),'utf8'), /Meera Nair/);

    // 4. AI Failure + Manual/Pattern Fallback + COD Packed while unpaid + Screenshot OCR upload
    await page.click('.floating-pill-nav [data-screen="add"]');
    await page.waitForSelector('#screen-add.active');
    srv.aiExtractor.setFailure(new AppError(502, 'AI_PROVIDER_ERROR', 'Simulated Gemini outage'));
    await page.fill('#chatPasteInput', 'Priya 9876543212 black kurti M 450 Coimbatore COD');
    await page.click('#readChatBtn');

    await page.waitForSelector('#aiErrorBox:not(.hidden)');
    assert.match(await page.locator('#aiErrorText').innerText(), /Simulated Gemini outage/i);
    await page.click('#aiFallbackPatternBtn');
    await page.waitForFunction(() => document.getElementById('orderName').value === 'Priya');
    assert.equal(await page.inputValue('#orderName'), 'Priya');
    assert.equal(await page.inputValue('#orderPaymentType'), 'Cash on delivery');

    // Change COD order status to Packed BEFORE saving -> allowed without bank confirmation!
    await page.selectOption('#orderStatus', 'Packed');
    await page.click('#addOrderForm button[type="submit"]');
    await page.waitForSelector('#screen-orders.active');
    const ordersHtml = await page.locator('#ordersListContainer').innerText();
    assert.match(ordersHtml, /COD PENDING/i);

    // Phase 1 regression: separated payment & fulfilment filters work together
    await page.click('#statusFilterPills [data-status="Unpaid"]');
    await page.click('#fulfilmentFilters [data-fulfilment="Packed"]');
    const combinedText = await page.locator('#ordersListContainer').innerText();
    assert.match(combinedText, /Priya/);
    assert.doesNotMatch(combinedText, /Meera Nair/);
    await page.click('#statusFilterPills [data-status="All"]');
    await page.click('#fulfilmentFilters [data-fulfilment="All"]');

    // Screenshot OCR flow with valid tiny PNG file buffer
    await page.click('.floating-pill-nav [data-screen="add"]');
    await page.waitForSelector('#screen-add.active');
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
    ]);
    await page.setInputFiles('#screenshotInput', {
      name: 'dm-screenshot.png',
      mimeType: 'image/png',
      buffer: pngBytes
    });
    await page.click('#extractImageBtn');
    await page.waitForFunction(() => document.getElementById('orderName').value === 'Priya Karthik');
    assert.equal(await page.inputValue('#orderName'), 'Priya Karthik');
    assert.equal(await page.inputValue('#screenshotInput'), '');
    assert.equal(await page.locator('#screenshotPreviewGrid img').count(),0);

    // Customers screen & Desktop 1440px responsiveness check
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click('.side-rail [data-screen="customers"]');
    await page.waitForSelector('#screen-customers.active');
    assert.match(await page.locator('#customersListContainer').innerText(), /Rekha Sharma/);
    const overflow1440 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(overflow1440, true, 'Desktop 1440px layout must have zero horizontal overflow');

    // Legal & PWA offline pages load cleanly
    const privacyRes = await page.goto(srv.baseUrl + '/privacy');
    assert.equal(privacyRes.status(), 200);
    const termsRes = await page.goto(srv.baseUrl + '/terms');
    assert.equal(termsRes.status(), 200);
    const offlineRes = await page.goto(srv.baseUrl + '/offline.html');
    assert.equal(offlineRes.status(), 200);

    // 5. Admin /admin Claim & Control Flow in fresh admin context
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const admPage = await adminCtx.newPage();

    // Register configured admin email first via API (or UI), verify, then claim on /admin UI
    await srv.emailService; // ensure spy ready
    await admPage.goto(srv.baseUrl + '/', { waitUntil: 'domcontentloaded' });
    await admPage.evaluate(async () => {
      await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Studio Owner', setupToken:'claim-e2e-token-555',
          terms: true,
          email: 'boss@shopdm.test',
          password: 'BossPassword123!',
          shopName: 'Owner Desk'
        })
      });
    });
    const bossMail = [...srv.emailService.sent].reverse().find((m) => m.to === 'boss@shopdm.test');
    await admPage.evaluate(async (tok) => {
      await fetch('/api/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: tok })
      });
    }, bossMail.token);

    await admPage.goto(srv.baseUrl + '/admin', { waitUntil: 'domcontentloaded' });
    await admPage.waitForSelector('#adminLoginView:not(.hidden)');
    await admPage.fill('#admEmail', 'boss@shopdm.test');
    await admPage.fill('#admPassword', 'BossPassword123!');
    await admPage.click('#adminLoginForm button[type="submit"]');

    await admPage.waitForSelector('#adm2faCode:visible');
    await admPage.fill('#adm2faCode',srv.emailService.sent.findLast(m=>m.type==='ADMIN_2FA').code);
    await admPage.click('#adminLoginForm button[type="submit"]');
    await admPage.waitForSelector('#adminClaimView:not(.hidden)');
    await admPage.fill('#admSetupToken', 'claim-e2e-token-555');
    await admPage.click('#adminClaimForm button[type="submit"]');

    await admPage.waitForSelector('#adminAppView:not(.hidden)');
    await admPage.waitForFunction(() => Number(document.getElementById('ovUsers').textContent) >= 2);
    assert.ok(Number(await admPage.locator('#ovUsers').innerText()) >= 2);

    // Update announcement banner & verify sellers see it
    await admPage.click('.tab-btn[data-tab="settings"]');
    await admPage.fill('#flagAnnouncement', 'Sunday dispatch holiday - orders ship Monday!');
    const settingsSaved = admPage.waitForResponse(r => r.url().endsWith('/api/admin/settings'));
    await admPage.click('#admSettingsForm button[type="submit"]');
    assert.equal((await settingsSaved).status(),200);

    // Suspend meera@seller.test on Users tab
    await admPage.click('.tab-btn[data-tab="users"]');
    await admPage.fill('#admUserSearch', 'meera@seller.test');
    await admPage.locator('#admUsersBody tr', { hasText: 'meera@seller.test' }).locator('button', { hasText: 'Suspend' }).click();
    await admPage.locator('#admUsersBody tr', {hasText:'meera@seller.test'}).getByText('Restore',{exact:true}).waitFor();
    assert.equal((await ctx.request.get(srv.baseUrl + '/api/auth/me')).status(),401);

    // Verify seller announcement banner renders on homepage and suspended seller gets blocked
    await page.goto(srv.baseUrl + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#announcementBanner:not(.hidden)');
    assert.match(await page.locator('#announcementBanner').innerText(), /Sunday dispatch holiday/);
  } finally {
    await browser.close();
    await srv.close();
  }
});
