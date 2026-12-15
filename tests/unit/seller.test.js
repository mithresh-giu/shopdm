const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.resolve(__dirname,'../../index.html'),'utf8');
function scopeBetween(start,end,env) {
  const i=source.indexOf(start), j=source.indexOf(end,i+start.length);
  assert.ok(i>=0 && j>i);
  vm.runInNewContext(source.slice(i,j),env);
  return env;
}

test('201 local orders survive an interrupted import and clear only after both batches are acknowledged',async()=>{
  const oldOrders=Array.from({length:201},(_,i)=>({name:'Order '+i,price:300,phone:'9876543210',item:'Kurti',status:'Unpaid'}));
  const received=new Set(), sizes=[];
  let cleared=false, fail=true, prompt;
  const env=scopeBetween('var importingOrders = false;', "document.getElementById('importLocalOrdersBtn').addEventListener",{
    isCloudActive:()=>true, state:{orders:oldOrders}, VALID_STATUSES:['Unpaid','Paid'],normalizePhoneDigits:p=>p,
    apiState:{user:{id:'seller'}},document:{getElementById:()=>({})},defaultState:()=>({orders:[]}),
    showToast(){},renderAll(){},syncCloudData:async()=>{},openConfirm:opts=>{prompt=opts;},
    STORAGE_KEY:'legacy',localStorage:{removeItem:()=>{cleared=true;}},
    apiFetch:async(url,opts)=>{
      const {orders,paymentConfirmed}=JSON.parse(opts.body);
      assert.equal(paymentConfirmed,true);
      sizes.push(orders.length);
      if (fail && orders.length===1) throw Error('interrupted');
      const before=received.size;
      orders.forEach(o=>received.add(o.clientOrderId));
      const importedCount=received.size-before;
      return {importedCount,skippedDuplicates:orders.length-importedCount};
    }
  });
  oldOrders[0].status='Paid';
  await env.migrateLocalOrdersToCloud();
  assert.match(prompt.body,/bank or UPI app/);
  assert.equal(sizes.length,0);
  await env.migrateLocalOrdersToCloud(true);
  assert.equal(cleared,false);
  assert.equal(env.state.orders.length,201);
  fail=false;
  await env.migrateLocalOrdersToCloud(true);
  assert.deepEqual(sizes,[200,1,200,1]);
  assert.equal(cleared,true);
  assert.equal(received.size,201);
  assert.equal(env.state.orders.length,0);
});

test('WhatsApp link encodes customer, product, total, shop and UPI destination',()=>{
  const env=scopeBetween('function buildWhatsAppReminderUrl(order)','async function persistStatusChange',{
    normalizePhoneDigits:p=>p,getActiveSettings:()=>({shopName:'Studio & Co',upiId:'studio@upi'}),formatINR:n=>'INR '+n
  });
  const link=new URL(env.buildWhatsAppReminderUrl({phone:'9876543210',name:'Priya',item:'Blue & white #2',quantity:2,price:900}));
  assert.equal(link.origin+link.pathname,'https://wa.me/919876543210');
  const message=link.searchParams.get('text');
  for (const part of ['Priya','Blue & white #2','INR 900','Studio & Co','studio@upi']) assert.ok(message.includes(part));
});

test('a second tap cannot send another order and a network retry keeps the same key',async()=>{
  const requests=[];
  const fields={orderPaymentType:'Online/UPI',orderStatus:'Unpaid',orderName:'Priya',orderPhone:'9876543210',orderItem:'Kurti',orderQty:'1',orderPrice:'450'};
  const env=scopeBetween('var pendingDraft = null;', "document.getElementById('addOrderForm').addEventListener",{
    crypto:require('node:crypto'),apiState:{user:{id:'seller'}},aiBusy:false,
    document:{getElementById:id=>({value:fields[id]||'',reset(){}}),querySelector:()=>({}),querySelectorAll:()=>[]},
    normalizePhoneDigits:p=>p,isCloudActive:()=>true,showToast(){},syncCloudData:async()=>{},
    discardScreenshots(){},clearAiReview(){},clearAiError(){},switchScreen(){},
    apiFetch:async(url,opts)=>{
      requests.push(JSON.parse(opts.body).clientOrderId);
      if(requests.length===1) throw Error('response lost');
      return {order:{status:'Unpaid'}};
    }
  });
  await Promise.all([env.commitNewOrder(false),env.commitNewOrder(false)]);
  assert.equal(requests.length,1);
  await env.commitNewOrder(false);
  assert.equal(requests[0],requests[1]);
  await env.commitNewOrder(false);
  assert.notEqual(requests[1],requests[2]);
});

test('partial sync failure keeps previously saved orders visible and warns instead of clearing state', async () => {
  const warningText = { textContent: '' };
  const warningBox = {
    hidden: true,
    classList: { toggle(cls, v) { if (cls === 'hidden') warningBox.hidden = Boolean(v); } }
  };
  const existingOrder = { id: 'o-1', name: 'Meera', status: 'Unpaid' };
  const env = scopeBetween('async function syncCloudData() {', 'async function checkBackendHealth()', {
    isCloudActive: () => true,
    apiState: { authenticated: true, shop: { id: 'shop-1' }, orders: [existingOrder], customers: [], dashboardStats: { totalOrders: 1 }, entitlements: null },
    document: { getElementById: (id) => (id === 'syncWarning' ? warningBox : warningText) },
    openAuthModal() {},
    apiFetch: async (url) => {
      if (url === '/api/dashboard/stats') throw Object.assign(new Error('Stats temporarily down'), { status: 503 });
      if (url === '/api/orders') return { orders: [existingOrder, { id: 'o-2', name: 'Kavya', status: 'Paid' }] };
      if (url === '/api/shop') return { shop: { id: 'shop-1', shopName: 'Zari' }, entitlements: { freeLaunchMode: true } };
      if (url === '/api/customers') throw Object.assign(new Error('Customer timeout'), { status: 504 });
      return {};
    }
  });
  await env.syncCloudData();
  assert.equal(env.apiState.orders.length, 2);
  assert.equal(env.apiState.dashboardStats.totalOrders, 1);
  assert.equal(warningBox.hidden, false);
  assert.match(warningText.textContent, /dashboard, customers/);
});
