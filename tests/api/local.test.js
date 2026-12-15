const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { openLocal } = require('../../scripts/local');
const { createLocalDevServer } = require('../../dev-server');

test('local HTTP server keeps users, sessions and orders after restart, with a private mail preview', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shopdm-local-'));
  const cfg = {appUrl:'http://127.0.0.1:8888'};
  const inbox = () => fs.readFileSync(path.join(dir,'inbox.html'),'utf8');
  let server, local, base, cookie = '';
  async function boot() {
    local = await openLocal(cfg,dir);
    server = createLocalDevServer(local);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    base = 'http://127.0.0.1:' + server.address().port;
    local.getConfig().appUrl = base;
  }
  async function stop() {
    if (server) await new Promise(resolve => server.close(resolve));
    if (local) await local.close();
    local = server = null;
  }
  async function request(route, body, expected = 200) {
    const res = await fetch(base + '/api/' + route, {
      method: body ? 'POST' : 'GET', headers: {cookie,origin:base,connection:'close','content-type':'application/json'},
      body: JSON.stringify(body)
    }).catch(error=>{throw Error(route+': '+error.message+(error.cause?.code?' ['+error.cause.code+']':''));});
    const json = await res.json();
    assert.equal(res.status,expected,route + ' ' + (json.error?.code || ''));
    const cookies = res.headers.getSetCookie();
    if (cookies.length) cookie = cookies.map(c => c.split(';')[0]).join('; ');
    return json;
  }
  try {
    await assert.rejects(openLocal({...cfg,isProduction:true},dir));
    await assert.rejects(openLocal({...cfg,databaseUrl:'postgres://example.org/db'},dir));
    await boot();
    await assert.rejects(openLocal(cfg,dir),/already open/);
    assert.equal((await request('health')).localMail,true);
    for (const file of ['inbox.html','session.key','admin-token.txt','.env','scripts/local.js']) {
      assert.equal((await fetch(base+'/'+file)).status,403);
    }
    const credentials = {email:'test@local.test',password:randomUUID()};
    const signup = await request('auth/register',{...credentials,name:'Test seller',shopName:'Store',terms:true},201);
    assert.equal(signup.signedIn,true);
    assert.equal(signup.requiresVerification,false);
    assert.doesNotMatch(inbox(),/#verifyToken=/);
    assert.equal((await request('auth/me')).user.email,credentials.email);
    await request('auth/refresh',{});
    await request('auth/logout',{});
    await request('auth/login',{...credentials,password:'incorrect'},401);
    await request('auth/login',credentials);
    const order = {clientOrderId:randomUUID(),name:'Buyer',phone:'9876543210',item:'Kurta',quantity:1,price:825,address:'Main Street 600001'};
    const {order:saved} = await request('orders',order,201);
    const stored = (await local.db.query('SELECT * FROM orders WHERE id=$1',[saved.id])).rows[0];
    assert.match(stored.private_data,/^v1\./);
    assert.equal(stored.address,null);
    assert.equal(stored.pincode,null);
    assert.equal(stored.customer_name,'');
    assert.notEqual(stored.phone,order.phone);
    const {reveal} = require('../../lib/customerData');
    assert.throws(() => reveal(local.getConfig(),{...stored,shop_id:randomUUID()}),{code:'CUSTOMER_DATA_UNAVAILABLE'});
    await stop();
    await boot();
    assert.equal((await request('auth/me')).user.email, credentials.email);
    assert.equal((await request('orders')).orders[0].id,saved.id);
    assert.equal((await request('orders',order)).replayed,true);
    assert.equal((await request('dashboard/stats')).pendingMoney,825);
    assert.equal((await request('customers')).customers[0].phone,order.phone);
    assert.equal((await request('orders?q=9876543210')).orders[0].address,order.address);
    assert.equal((await request('orders?q=Main')).orders[0].pincode,'600001');
    await local.db.query("UPDATE feature_flags SET enabled=false WHERE key='free_launch_mode'");
    await local.db.query("UPDATE plans SET monthly_order_limit=2 WHERE code='FREE'");
    assert.equal((await request('shop')).entitlements.planCode,'FREE');
    const attempts = await Promise.all([1,2].map(() => fetch(base+'/api/orders',{
      method:'POST',headers:{origin:base,cookie,'content-type':'application/json'},
      body:JSON.stringify({...order,clientOrderId:randomUUID()})
    })));
    assert.deepEqual(attempts.map(r=>r.status).sort(),[201,403]);
    assert.equal((await request('dashboard/stats')).totalOrders,2);
    const {snapshot,restore}=require('../../scripts/recovery');
    const backupDir=path.join(dir,'backup-test');
    const backupKey=require('node:crypto').randomBytes(32).toString('hex');
    const archive=await snapshot(local.db,local.getConfig(),backupDir,backupKey);
    const restoredSummary=await restore(archive,backupKey);
    assert.equal(restoredSummary.users,1);
    assert.equal(restoredSummary.orders,2);
    assert.ok(Number.isFinite(Date.parse(restoredSummary.created)));
    await assert.rejects(restore(archive,'0'.repeat(64)));
    const cliVerify = require('node:child_process').spawnSync(
      process.execPath,
      [path.resolve(__dirname, '../../scripts/recovery.js'), 'verify', archive],
      { env: { ...process.env, BACKUP_KEY: backupKey }, encoding: 'utf8' }
    );
    assert.equal(cliVerify.status, 0, cliVerify.stderr);
    assert.match(cliVerify.stdout, /Recovery verified/);
    await request('auth/forgot-password',{email:credentials.email});
    const reset = inbox().match(/<h2>(\d{6})<\/h2>/)[1];
    await request('auth/reset-password',{email:credentials.email,code:reset,newPassword:randomUUID()});
    await request('auth/me',undefined,401);
  } finally {
    await stop();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
