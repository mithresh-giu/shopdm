const test = require('node:test');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {createLocalDevServer} = require('../../dev-server');
const {createTestPgDb,createTestConfig,createTestEmailSpy,createTestAiSpy} = require('../helpers/pgMemDb');

async function fixture() {
  const db=await createTestPgDb();
  const cfg=createTestConfig({adminEmail:'owner@shopdm.test'});
  Object.assign(cfg,{localMail:true,databaseUrl:'',emailApiKey:'',geminiApiKey:''});
  const emailService=createTestEmailSpy();
  const server=createLocalDevServer({db,getConfig:()=>cfg,emailService,aiExtractor:createTestAiSpy()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {db,emailService,url:`http://127.0.0.1:${server.address().port}`,close:()=>new Promise(resolve=>server.close(resolve))};
}

async function browser() {
  const bundled=require('node:fs').existsSync(chromium.executablePath());
  return chromium.launch({...(!bundled?{channel:'msedge'}:{}),headless:true,timeout:15000});
}

test('health outage does not block login, retry distinguishes offline, 5xx, 401 and 429',async()=>{
  const srv=await fixture();
  let b;
  try {
    b=await browser();
    const page=await b.newPage({viewport:{width:360,height:780},reducedMotion:'reduce',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
    await page.route('**/api/health',r=>r.fulfill({status:503,json:{status:'unavailable',dbConnected:false,error:{code:'DATABASE_NOT_CONFIGURED',message:'Production PostgreSQL is not configured. Set DATABASE_URL.'}}}));
    let count=0;
    await page.route('**/api/auth/login',r=>{
      const status=[0,502,503,401,429][count++];
      if(status===503) return r.fulfill({status,json:{error:{code:'DATABASE_NOT_CONFIGURED',message:'Production PostgreSQL is not configured (DATABASE_URL).'}}});
      return status?r.fulfill({status,json:{error:{details:{retryAfterSeconds:3}}}}):r.abort();
    });
    await page.goto(srv.url);
    await page.keyboard.press('Escape');
    await page.click('#checkConnection');
    await page.locator('#connectionStatus').filter({hasText:'DATABASE_URL'}).waitFor();
    await page.fill('#authEmail','test@example.test');
    await page.fill('#authPassword','test-only');
    for(const text of ['No connection','Request failed (502)','DATABASE_URL','Email or password is wrong','Too many attempts']){
      await page.click(count?'#authRetry':'#authSubmitBtn');
      await page.locator('#authErrorBox').filter({hasText:text}).waitFor();
      if(count<5) assert.equal(await page.textContent('#authSubmitLabel'),'Log In');
    }
    assert.equal(count,5);
    assert.ok(await page.isDisabled('#authRetry'));
    await page.unroute('**/api/health');
    await page.click('#checkConnection');
    await page.locator('#connectionStatus').filter({hasText:'Connected to ShopDM'}).waitFor();
  } finally {await b?.close();await srv.close();}
});

test('Google button fits both forms at 360px, submits by keyboard and handles rejection', async()=>{
  const srv=await fixture();
  let b;
  try {
    b=await browser();
    const page=await b.newPage({viewport:{width:360,height:780},reducedMotion:'reduce',serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    await page.route('https://cdnjs.cloudflare.com/**',r=>r.abort());
    await page.route('**/api/health',r=>r.fulfill({json:{status:'ok',dbConnected:true,googleClientId:'example.apps.googleusercontent.com'}}));
    await page.route('https://accounts.google.com/gsi/client',r=>r.fulfill({contentType:'application/javascript',body:`
      let callback;
      window.google={accounts:{id:{
        initialize(opts){callback=opts.callback;},
        renderButton(el,opts){
          const btn=document.createElement('button');
          btn.textContent='Continue with Google';
          btn.style.width=opts.width+'px';
          btn.onclick=()=>callback({credential:'fixture'});
          el.appendChild(btn);
        }
      }}};
    `}));
    await page.route('**/api/auth/google',r=>r.fulfill({status:401,json:{error:{code:'INVALID_GOOGLE'}}}));
    await page.goto(srv.url);
    await page.keyboard.press('Escape');
    const google=page.getByRole('button',{name:'Continue with Google'});
    for(const signup of [false,true]){
      if(signup){await page.click('#authTabRegister');await page.check('#authTerms');}
      await google.waitFor();
      await google.scrollIntoViewIfNeeded();
      const rect=await google.boundingBox();
      assert.ok(rect.x>=0 && rect.x+rect.width<=360);
      await google.focus();
      await page.keyboard.press('Enter');
      await page.locator('#authErrorBox').filter({hasText:'Google sign-in failed'}).waitFor();
    }
  } finally {await b?.close();await srv.close();}
});

test('ShopDM intro fallback, reduced motion, keyboard flow and auth layouts at 360px and 1440px',async()=>{
  const srv=await fixture();
  let b;
  try {
    b=await browser();
    const context=await b.newContext({viewport:{width:360,height:780},reducedMotion:'reduce'});
    const page=await context.newPage();
    await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
    await page.goto(srv.url+'/?intro=1',{waitUntil:'domcontentloaded'});
    await page.locator('#introOverlay:not(.hidden)').waitFor();
    assert.equal(await page.evaluate(()=>typeof window.gsap),'undefined','GSAP blocked case must use the CSS fallback');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>document.getElementById('introOverlay').classList.contains('hidden'));
    await page.locator('#authModal.open').waitFor();
    assert.equal(await page.locator('#introSkipBtn').count(),1);
    assert.equal(await page.locator('#authEmail').getAttribute('autocomplete'),'username');
    assert.equal(await page.locator('#authPassword').getAttribute('autocomplete'),'current-password');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'authPassword','Tab should move through the login fields');
    assert.equal(await page.evaluate(()=>getComputedStyle(document.activeElement).outlineWidth),'3px','keyboard focus should be visible');
    let widthOk=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
    assert.equal(widthOk,true,'auth screen should fit a 360px viewport');
    await page.setViewportSize({width:1440,height:900});
    widthOk=await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth);
    assert.equal(widthOk,true,'auth screen should fit a 1440px viewport');
    await page.goto(srv.url,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.getElementById('introOverlay').classList.contains('hidden'));
    await page.locator('#authModal.open').waitFor();
    await context.close();
  } finally { await b?.close(); await srv.close(); }
});

test('ShopDM auth handles loading, generic bad login, success, and a suspended account',async()=>{
  const srv=await fixture();
  let b;
  try {
    b=await browser();
    const page=await b.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
    await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
    await page.goto(srv.url+'/?intro=1',{waitUntil:'domcontentloaded'});
    await page.keyboard.press('Escape');
    await page.locator('#authModal.open').waitFor();
    await page.click('#authTabRegister');
    await page.fill('#authName','Parcel Seller');
    await page.fill('#authEmail','parcel@shop.test');
    await page.fill('#authPassword','ParcelPass123!');
    await page.fill('#authShopName','Parcel Shop');
    await page.check('#authTerms');
    assert.equal(await page.locator('#authPasswordStrength').isVisible(),true);
    assert.equal(await page.locator('#authStrengthFill').evaluate(el=>el.parentElement.getAttribute('aria-valuenow')),'4');
    let release;
    await page.route('**/api/auth/register',async route=>{
      await new Promise(resolve=>{release=resolve;});
      await route.continue();
    });
    await page.click('#authSubmitBtn');
    await page.locator('#authSubmitBtn.is-loading').waitFor();
    release();
    await page.locator('#authModal').waitFor({state:'hidden'});
    assert.equal((await page.evaluate(()=>Object.keys(localStorage).join(','))).match(/password|token/i),null);

    await page.evaluate(()=>fetch('/api/auth/logout',{method:'POST'}));
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#authModal.open').waitFor();
    await page.fill('#authEmail','parcel@shop.test');
    await page.fill('#authPassword','wrong-password');
    let releaseLogin;
    await page.route('**/api/auth/login',async route=>{
      await new Promise(resolve=>{releaseLogin=resolve;});
      await route.continue();
    });
    await page.click('#authSubmitBtn');
    await page.locator('#authSubmitBtn.is-loading').waitFor();
    releaseLogin();
    await page.locator('#authErrorBox').filter({hasText:'Email or password is wrong'}).waitFor();
    assert.doesNotMatch(await page.locator('#authErrorBox').innerText(),/not found|does not exist/i);

    await page.unroute('**/api/auth/login');
    await page.fill('#authPassword','ParcelPass123!');
    await page.click('#authSubmitBtn');
    await page.locator('#authModal').waitFor({state:'hidden'});
    assert.equal((await page.request.get(srv.url+'/api/auth/me')).status(),200);

    await page.evaluate(()=>fetch('/api/auth/logout',{method:'POST'}));
    await srv.db.query("UPDATE users SET status='SUSPENDED' WHERE email='parcel@shop.test'");
    await page.reload({waitUntil:'domcontentloaded'});
    await page.locator('#authModal.open').waitFor();
    await page.fill('#authEmail','parcel@shop.test');
    await page.fill('#authPassword','ParcelPass123!');
    await page.click('#authSubmitBtn');
    await page.locator('#authErrorBox').filter({hasText:'account is currently locked'}).waitFor();
    for(let i=0;i<7;i++){
      await page.fill('#authPassword','wrong-password');
      await page.click('#authSubmitBtn');
      await page.locator('#authErrorBox').filter({hasText:'Email or password is wrong'}).waitFor();
    }
    await page.fill('#authPassword','ParcelPass123!');
    await page.click('#authSubmitBtn');
    await page.locator('#authErrorBox').filter({hasText:'Too many attempts. Try again in'}).waitFor();
    assert.equal(await page.locator('#authSubmitBtn').isDisabled(),true,'rate limited login should show a running countdown');
  } finally { await b?.close(); await srv.close(); }
});

test('unverified login clearly asks for verification and shows resend action',async()=>{
  const srv=await fixture();
  let b;
  try {
    b=await browser();
    const page=await b.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
    await page.route('https://cdnjs.cloudflare.com/**',route=>route.abort());
    await page.route('**/api/auth/login',route=>route.fulfill({status:403,json:{error:{code:'EMAIL_NOT_VERIFIED',message:'Please verify your email first.'}}}));
    await page.goto(srv.url+'/?intro=1',{waitUntil:'domcontentloaded'});
    await page.keyboard.press('Escape');
    await page.locator('#authModal.open').waitFor();
    await page.fill('#authEmail','unverified@shop.test');
    await page.fill('#authPassword','CorrectButUnverified123!');
    await page.click('#authSubmitBtn');
    await page.locator('#authErrorBox').filter({hasText:'Please verify your email first'}).waitFor();
    assert.equal(await page.locator('#authResendVerifyBtn').isVisible(),true);
    assert.equal(await page.locator('#authModalTitle').innerText(),'Your parcel is on its way');
  } finally { await b?.close(); await srv.close(); }
});
