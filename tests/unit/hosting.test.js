const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { publicFiles, build } = require('../../scripts/build');
const { connectionOptions } = require('../../lib/connection');
const { runMigrations } = require('../../db/migrate');
const { handleHealth } = require('../../lib/handlers/authHandlers');
const { isDatabaseUnavailable } = require('../../lib/db');
const { resolveDatabaseUrl } = require('../../lib/db');

test('public build rejects configured secrets and private key material',()=>{
  const {checkPublicContent} = require('../../scripts/build');
  const secret = require('node:crypto').randomUUID();
  assert.throws(()=>checkPublicContent('var token="'+secret+'"',{JWT_SECRET:secret}),/secret/);
  assert.throws(()=>checkPublicContent('var smsKey="'+secret+'"',{MSG91_AUTH_KEY:secret}),/secret/);
  assert.throws(()=>checkPublicContent('-----BEGIN PRIVATE KEY-----',{}),/secret/);
  checkPublicContent('Read a message locally',{});
});

test('static allowlist excludes database, environment and source files', () => {
  build();
  const files = fs.readdirSync('dist', {recursive:true}).filter(f=>fs.statSync(path.join('dist',f)).isFile());
  assert.deepEqual(files.map(f=>f.split(path.sep).join('/')).sort(), [...publicFiles].sort());
  assert.ok(!publicFiles.some(f=>/env|lib|db\/|test|package/.test(f)));
});

test('build clears cached output and republishes only allowlisted assets', () => {
  fs.mkdirSync('dist', { recursive: true });
  fs.writeFileSync('dist/stale-netlify-cache-file.txt', 'stale');
  require('../../scripts/build').build();
  assert.equal(fs.existsSync('dist/stale-netlify-cache-file.txt'), false);
  const files = fs.readdirSync('dist', { recursive: true }).filter(f => fs.statSync(path.join('dist',f)).isFile());
  assert.equal(files.length, require('../../scripts/build').publicFiles.length);
  assert.ok(files.every(f => require('../../scripts/build').publicFiles.includes(f.split(path.sep).join('/'))));
});
test('every function has an API rewrite and a loadable handler', () => {
  const config = fs.readFileSync('netlify.toml','utf8');
  assert.match(config,/publish = "dist"/);
  const routes = [...config.matchAll(/from = "(\/api\/[^"]+)"\s+to = "\/\.netlify\/functions\/([^"?]+)([^"]*)"/g)];
  assert.deepEqual(routes.map(r=>r[2]+'.js').sort(),fs.readdirSync('netlify/functions').sort());
  for (const [,route,name,query] of routes) {
    assert.equal(typeof require('../../netlify/functions/'+name).handler,'function');
    if (route.includes(':id')) assert.equal(query,'?id=:id');
  }
});
test('remote TLS stays verified with provider options and misleading database names', () => {
  const options=connectionOptions('postgresql://db.example/localhost?sslmode=require&channel_binding=require',true);
  assert.equal(options.ssl.rejectUnauthorized,true);
  assert.equal(new URL(options.connectionString).search,'');
  assert.throws(()=>connectionOptions('postgres://localhost/shop',true));
  assert.throws(()=>connectionOptions('postgres://remote.example/shop?ssl=false'));
  assert.equal(connectionOptions('postgres://127.0.0.1/shop').ssl,false);
});
test('Netlify Database connection API is preferred in Functions and local DATABASE_URL remains supported', () => {
  assert.equal(resolveDatabaseUrl({databaseUrl:'postgres://old.example/shop'}, {NETLIFY:'true'}, ()=>'postgres://native.example/shop'), 'postgres://native.example/shop');
  assert.equal(resolveDatabaseUrl({databaseUrl:'',isProduction:true}, {NODE_ENV:'production'}, ()=>'postgres://native-runtime.example/shop'), 'postgres://native-runtime.example/shop');
  assert.equal(resolveDatabaseUrl({databaseUrl:'postgres://external.example/shop',isProduction:true}, {DATABASE_URL:'postgres://external.example/shop'}, ()=>'postgres://unused.example/shop'), 'postgres://external.example/shop');
  assert.equal(resolveDatabaseUrl({databaseUrl:''}, {NETLIFY:'true',NETLIFY_DB_URL:'postgres://native-env.example/shop'}, () => { throw Error('runtime resolver unavailable'); }), 'postgres://native-env.example/shop');
  assert.equal(resolveDatabaseUrl({databaseUrl:'postgres://local.example/shop'}, {NETLIFY:'false'}), 'postgres://local.example/shop');
  assert.equal(resolveDatabaseUrl({databaseUrl:''}, {NETLIFY:'false',NETLIFY_DB_URL:'postgres://netlify.example/shop'}), 'postgres://netlify.example/shop');
  assert.throws(() => resolveDatabaseUrl({databaseUrl:''}, {NETLIFY:'true'}, () => { throw Error('not configured'); }), error => error.code === 'DATABASE_NOT_CONFIGURED');
});
test('native migrations preserve the existing SQL schema without destructive statements', () => {
  const originalDir = path.resolve('db/migrations');
  const netlifyDir = path.resolve('netlify/database/migrations');
  const originals = fs.readdirSync(originalDir).filter(name => name.endsWith('.sql')).sort();
  assert.deepEqual(fs.readdirSync(netlifyDir).sort(), originals);
  for (const name of originals) {
    const source = fs.readFileSync(path.join(originalDir,name),'utf8');
    const native = fs.readFileSync(path.join(netlifyDir,name),'utf8');
    assert.equal(native,source,name);
    assert.doesNotMatch(native,/\b(DROP\s+(TABLE|SCHEMA|DATABASE)|TRUNCATE\s+|DELETE\s+FROM)\b/i,name);
  }
});
test('email diagnostics are registered, login has an explicit unverified state, and one-time verification is narrowly scoped', () => {
  const config = fs.readFileSync('netlify.toml','utf8');
  assert.match(config,/from = "\/api\/health\/email"\s+to = "\/.netlify\/functions\/health-email"/);
  const page = fs.readFileSync('index.html','utf8');
  assert.match(page,/Please verify your email first\./);
  assert.match(page,/regRes\.emailSent === false/);
  assert.match(page,/If an account exists for ' \+ authResetEmail/);
  assert.match(page,/resetPayload\.code = resetInput/);
  const script = fs.readFileSync('scripts/verify-email-once.js','utf8');
  assert.match(script,/WHERE id = \$1 AND email = \$2 AND email_verified = FALSE/);
  assert.match(script,/SHOPDM_VERIFY_EMAIL/);
  assert.match(script,/SHOPDM_ALLOW_PRODUCTION_EMAIL_VERIFY/);
  assert.doesNotMatch(script,/DELETE\s+FROM|TRUNCATE\s+|DROP\s+/i);
});
test('SMS controls stay unavailable by default while email account flows remain visible', () => {
  const config = fs.readFileSync('.env.example','utf8');
  const page = fs.readFileSync('index.html','utf8');
  const sms = require('../../lib/sms');
  assert.match(config,/^SMS_AUTH_ENABLED=false$/m);
  assert.equal(sms.isSmsConfigured({msg91AuthKey:'configured',msg91OtpTemplateId:'configured'}),false);
  assert.match(page,/Phone verification is paused/);
  assert.match(page,/option value="EMAIL">Email code/);
  assert.match(page,/option value="SMS" hidden/);
});
test('migration error rolls back and releases the same connection',async()=>{
  const calls=[];
  const client={query:async sql=>{
    calls.push(sql);
    if(sql.startsWith('SELECT version')) return {rows:[]};
    if(sql.includes('CREATE TABLE IF NOT EXISTS users')) throw Error('ddl');
  },release:()=>calls.push('release')};
  await assert.rejects(runMigrations({connect:async()=>client}),/ddl/);
  assert.deepEqual(calls.slice(-2),['ROLLBACK','release']);
});
test('database outage produces a failing health check',async()=>{
  const response=await handleHealth({cfg:{databaseUrl:'postgresql://db.invalid/shopdm'},db:{query:async()=>{throw Error('offline')}}});
  assert.equal(response.statusCode,503);
  assert.equal(response.body.dbConnected,false);
  assert.equal(response.body.error.code,'DATABASE_UNAVAILABLE');
  const missing=await handleHealth({cfg:{databaseUrl:''},db:{query:async()=>{throw Object.assign(Error('missing'),{code:'DATABASE_NOT_CONFIGURED'})}}});
  assert.equal(missing.body.error.code,'DATABASE_NOT_CONFIGURED');
  const nativeDbOutage=await handleHealth({cfg:{databaseUrl:''},db:{query:async()=>{throw Object.assign(Error('offline'),{code:'ECONNREFUSED'})}}});
  assert.equal(nativeDbOutage.body.error.code,'DATABASE_UNAVAILABLE');
  assert.equal(nativeDbOutage.body.authConfigured,false);
  assert.equal(nativeDbOutage.body.dataEncryptionConfigured,false);
});

test('PostgreSQL connectivity and configuration errors are classified safely',()=>{
  for(const code of ['ECONNREFUSED','ECONNRESET','EAI_AGAIN','ENETUNREACH','ETIMEDOUT','57P03','53300','28P01','3D000','08006']) {
    assert.equal(isDatabaseUnavailable({code}),true,code);
  }
  assert.equal(isDatabaseUnavailable({code:'DATABASE_NOT_CONFIGURED'}),true);
  assert.equal(isDatabaseUnavailable({code:'DATABASE_CONFIGURATION'}),false);
  assert.equal(isDatabaseUnavailable({code:'23505'}),false);
});

test('Netlify site and branch must match, with no preview deployments',()=>{
  const { checkTarget } = require('../../scripts/build');
  const config = fs.readFileSync('netlify.toml','utf8');
  assert.match(config,/\[context\.production\.environment\][\s\S]*?NODE_ENV = "production"/);
  assert.match(config,/SHOPDM_ENV = "production"/);
  assert.match(config,/APP_URL = "https:\/\/shopdm\.netlify\.app"/);
  const env = {NETLIFY:'true',CONTEXT:'production',BRANCH:'staging',SHOPDM_ENV:'staging'};
  checkTarget(env);
  checkTarget({...env,BRANCH:'main',SHOPDM_ENV:'production'});
  assert.throws(()=>checkTarget({...env,BRANCH:'main'}));
  assert.throws(()=>checkTarget({...env,CONTEXT:'deploy-preview'}));
});

test('Netlify origin defaults to the canonical site when APP_URL is absent',()=>{
  const { getConfig } = require('../../lib/config');
  const keys = ['NETLIFY','APP_URL','URL'];
  const previous = Object.fromEntries(keys.map(key => [key,process.env[key]]));
  try {
    process.env.NETLIFY = 'true';
    delete process.env.APP_URL;
    process.env.URL = 'https://deploy-preview--shopdm.netlify.app';
    assert.equal(getConfig().appUrl,'https://shopdm.netlify.app');
    process.env.APP_URL = 'https://custom.example';
    assert.equal(getConfig().appUrl,'https://custom.example');
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('published pages use external scripts and never persist account data in localStorage',()=>{
  const config = fs.readFileSync('netlify.toml','utf8');
  const scripts = config.match(/script-src ([^;]+)/)[1];
  assert.doesNotMatch(scripts,/'unsafe-inline'|'unsafe-eval'/);
  assert.match(config,/frame-ancestors 'none'/);
  assert.match(config,/Strict-Transport-Security/);
  for (const page of ['index','admin']) {
    const html = fs.readFileSync('dist/'+page+'.html','utf8');
    assert.doesNotMatch(html,/<script>|\son\w+=/i);
    assert.ok(html.includes('src="/'+page+'.js"'));
    const js = fs.readFileSync('dist/'+page+'.js','utf8');
    assert.doesNotMatch(js,/localStorage\.setItem|\.innerHTML\s*=/);
    assert.match(js,/\/api\/auth\/refresh/);
  }
});
