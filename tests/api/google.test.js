const test = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync,randomUUID} = require('node:crypto');
const jwt = require('jsonwebtoken');
const {OAuth2Client} = require('google-auth-library');
const {createEndpoint} = require('../../lib/http');
const {handleGoogle,handleLogin,handleMe} = require('../../lib/handlers/authHandlers');
const {hashPassword} = require('../../lib/crypto');
const {createTestPgDb,createTestConfig,createTestEmailSpy} = require('../helpers/pgMemDb');

const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const audience='shop-test.apps.googleusercontent.com';
const email='seller@gmail.com';
const origin='https://shop.example.test';
function sign(fields={}) {
  const now=Math.floor(Date.now()/1000);
  return jwt.sign({iss:'https://accounts.google.com',aud:audience,sub:'google-1',
    email,email_verified:true,iat:now-60,exp:now+300,...fields},privateKey,{algorithm:'RS256',keyid:'test'});
}

async function fixture(t) {
  // Replace only Google's key download. The SDK verifies actual RSA signatures.
  t.mock.method(OAuth2Client.prototype,'getFederatedSignonCertsAsync',async()=>({
    certs:{test:publicKey.export({format:'pem',type:'spki'})}
  }));
  const db=await createTestPgDb();
  t.after(()=>db.pool.end());
  const cfg=createTestConfig({googleClientId:audience,appUrl:origin,isProduction:true,adminEmail:'owner@gmail.com'});
  const emailService=createTestEmailSpy();
  async function call(fn,body,cookie='') {
    const res=await createEndpoint(fn,{db,getConfig:()=>cfg,emailService})({
      headers:{origin,'content-type':'application/json',cookie},
      httpMethod:fn===handleMe?'GET':'POST',body:JSON.stringify(body)
    });
    return {status:res.statusCode,json:JSON.parse(res.body),cookies:res.multiValueHeaders?.['Set-Cookie']||[]};
  }
  async function seed(address=email,role='USER') {
    const id=randomUUID();
    await db.query("INSERT INTO users (id,name,email,email_verified,password_hash,role) VALUES ($1,'Seller',$2,true,$3,$4)",
      [id,address,await hashPassword('ShopPassword123'),role]);
    await db.query("INSERT INTO shops (id,user_id,shop_name) VALUES ($1,$2,'Existing shop')",[randomUUID(),id]);
    return id;
  }
  return {db,call,seed,emailService,google:(credential=sign(),extra={})=>call(handleGoogle,{credential,terms:true,...extra})};
}

test('Google signup creates a verified seller and the normal secure session, then matches by subject',async t=>{
  const {db,google,call}=await fixture(t);
  const res=await google();
  assert.equal(res.status,200);
  assert.equal(res.cookies.length,2);
  for(const cookie of res.cookies) {
    assert.match(cookie,/HttpOnly/); assert.match(cookie,/SameSite=Strict/);
    assert.match(cookie,/; Secure/); assert.doesNotMatch(cookie,/Domain=/);
  }
  const me=await call(handleMe,{},res.cookies.map(c=>c.split(';')[0]).join('; '));
  assert.equal(me.json.user.email,email);
  const again=await google(sign({email:'changed@gmail.com'}));
  assert.equal(again.json.user.id,res.json.user.id);
  assert.deepEqual((await db.query('SELECT email_verified,google_sub FROM users')).rows,[{email_verified:true,google_sub:'google-1'}]);
});

for (const [reason,fields] of Object.entries({
  audience:{aud:'other'},issuer:{iss:'https://example.test'},expiry:{exp:Math.floor(Date.now()/1000)-1},
  unverified:{email_verified:false},signature:{}
})) test('Google rejects invalid '+reason+' with a generic error',async t=>{
  const {google,db}=await fixture(t);
  let token=sign(fields);
  if(reason==='signature')token=token.replace(/\.[^.]+$/,'.invalid');
  const res=await google(token);
  assert.equal(res.status,401);
  assert.equal(res.json.error.code,'INVALID_GOOGLE');
  assert.equal(res.cookies.length,0);
  assert.equal((await db.query('SELECT id FROM users')).rows.length,0);
});

test('Google links verified email and keeps password login working, rejects different subject and suspension',async t=>{
  const {db,google,call,seed}=await fixture(t);
  const id=await seed();
  assert.equal((await google()).json.user.id,id);
  assert.equal((await call(handleLogin,{email,password:'ShopPassword123'})).json.user.id,id);
  assert.equal((await google(sign({sub:'different'}))).status,401);
  await db.query("UPDATE users SET status='SUSPENDED'");
  const blocked=await google();
  assert.equal(blocked.json.error.code,'ACCOUNT_SUSPENDED');
  assert.equal(blocked.cookies.length,0);
});

test('Google shares password login rate limits',async t=>{
  const {google,call}=await fixture(t);
  for(let i=0;i<10;i++) assert.equal((await call(handleLogin,{email,password:'wrong'})).status,401);
  const res=await google();
  assert.equal(res.status,429);
  assert.ok(res.json.error.details.retryAfterSeconds>0);
});

test('Google cannot register reserved admin and requires two-factor before issuing cookies',async t=>{
  const {google,seed,emailService}=await fixture(t);
  const token=sign({email:'owner@gmail.com'});
  assert.equal((await google(token)).status,403);
  await seed('owner@gmail.com','ADMIN');
  const res=await google(token);
  assert.equal(res.json.requiresTwoFactor,true);
  assert.equal(res.cookies.length,0);
  assert.equal(emailService.sent.at(-1).type,'ADMIN_2FA');
});
