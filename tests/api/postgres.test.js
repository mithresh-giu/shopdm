const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const { createTestConfig } = require('../helpers/pgMemDb');
const { issue } = require('../../lib/sessions');
const { handleOrders,handleOrderStatus,handleExportOrdersCsv,handleImportOrders } = require('../../lib/handlers/sellerHandlers');

test('Postgres in memory: migrations, runtime grants, seller writes and deletion cascade',async()=>{
  const pg = new PGlite();
  try {
    for (const name of readdirSync('db/migrations').filter(x=>x.endsWith('.sql')).sort()) {
      await pg.exec(readFileSync('db/migrations/'+name,'utf8'));
    }
    await pg.exec('CREATE ROLE shopdm_runtime');
    await pg.exec(readFileSync('db/runtime-grants.sql','utf8'));
    await pg.exec('SET ROLE shopdm_runtime');
    await assert.rejects(pg.query('DELETE FROM schema_migrations'),{code:'42501'});
    const db={query:pg.query.bind(pg),withTransaction:fn=>pg.transaction(fn)};
    const cfg=createTestConfig();
    const user={id:randomUUID(),shop_id:randomUUID()};
    await pg.query('INSERT INTO users(id,name,email,password_hash,email_verified) VALUES ($1,$2,$3,$4,TRUE)',
      [user.id,'Test seller','shop@integration.test',randomUUID()]);
    await pg.query('INSERT INTO shops(id,user_id,shop_name) VALUES ($1,$2,$3)',[user.shop_id,user.id,'Integration']);
    const cookies=await issue({db,cfg},user,false);
    const ctx={db,cfg,headers:{cookie:cookies.map(x=>x.split(';')[0]).join('; ')},query:{},method:'POST'};
    const order={clientOrderId:randomUUID(),name:'Priya',phone:'9876543210',item:'Kurti',price:450,quantity:1};
    const result=await handleOrders({...ctx,parsedBody:order});
    assert.equal(result.statusCode,201);
    assert.equal((await handleOrders({...ctx,parsedBody:order})).body.replayed,true);
    const paid=await handleOrderStatus({...ctx,method:'PATCH',path:'/api/orders/'+result.body.order.id+'/status',parsedBody:{status:'Packed',paymentConfirmed:true}});
    assert.equal(paid.body.order.paymentStatus,'PAID');
    const imported=await handleImportOrders({...ctx,parsedBody:{orders:[{...order,clientOrderId:'old-1'}]}});
    assert.equal(imported.body.importedCount,1);
    const csv=await handleExportOrdersCsv({...ctx,method:'GET'});
    assert.equal(csv.rawBody.split('\r\n').length,3);
    await pg.query("INSERT INTO orders(id,shop_id,order_code,customer_name,phone,product_name,total_price) VALUES ($1,$2,'legacy','Buyer','9876543210','Scarf',250)",[randomUUID(),user.shop_id]);
    const {backfill} = require('../../lib/customerData');
    assert.equal(await pg.transaction(tx=>backfill(tx,cfg)),1);
    assert.equal(await pg.transaction(tx=>backfill(tx,cfg)),0);
    assert.match((await handleExportOrdersCsv({...ctx,method:'GET'})).rawBody,/Buyer,9876543210,Scarf/);
    await pg.query('DELETE FROM users WHERE id=$1',[user.id]);
    const counts=await pg.query('SELECT (SELECT count(*) FROM orders)+(SELECT count(*) FROM shops)+(SELECT count(*) FROM auth_sessions) AS remaining');
    assert.equal(Number(counts.rows[0].remaining),0);
  } finally { await pg.close(); }
});
