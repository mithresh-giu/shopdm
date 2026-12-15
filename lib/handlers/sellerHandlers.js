const crypto = require('crypto');
const { protect, reveal, orderView, phoneIndex } = require('../customerData');
const { AppError } = require('../errors');
const { authenticateRequest } = require('../auth');
const { withShopLock, assertCanCreateOrder, getUserEntitlements, getIstDayBoundsUtc } = require('../plans');
const { parseJsonBody, extractPathId } = require('../http');
const {
  shopUpdateSchema,
  customerProfileSchema,
  orderCreateSchema,
  orderUpdateSchema,
  orderStatusSchema,
  importOrdersSchema,
  toDbPaymentMethod,
  toDbStatuses,
  toUiStatus,
  extractPincode,
  escapeCsvCell
} = require('../validation');

function generateOrderCode() {
  return 'ORD-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase();
}

async function handleShop(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  if (reqCtx.method === 'GET') {
    const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
    return {
      body: {
        shop: { id: auth.shopId, shopName: auth.shopName, upiId: auth.upiId },
        entitlements
      }
    };
  }

  if (reqCtx.method === 'PUT') {
    const input = shopUpdateSchema.parse(parseJsonBody(reqCtx));
    const res = await reqCtx.db.query(
      'UPDATE shops SET shop_name = $1, upi_id = $2, updated_at = NOW() WHERE id = $3 RETURNING id, shop_name, upi_id',
      [input.shopName, input.upiId || null, auth.shopId]
    );
    const updated = res.rows[0];
    return {
      body: {
        shop: { id: updated.id, shopName: updated.shop_name, upiId: updated.upi_id || '' }
      }
    };
  }

  throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET or PUT.');
}

async function handleDashboardStats(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const { startUtc, endUtc } = getIstDayBoundsUtc();
  const [grouped, today, recent, entitlements] = await Promise.all([
    reqCtx.db.query(
      `SELECT payment_status, delivery_status, payment_method, COUNT(*) AS n, SUM(total_price) AS amount
       FROM orders WHERE shop_id=$1 GROUP BY payment_status,delivery_status,payment_method`, [auth.shopId]),
    reqCtx.db.query(
      "SELECT COUNT(*) AS n, SUM(total_price) AS amount, SUM(CASE WHEN payment_status='PAID' THEN total_price ELSE 0 END) AS received FROM orders WHERE shop_id=$1 AND created_at >= $2 AND created_at < $3",
      [auth.shopId,startUtc,endUtc]),
    reqCtx.db.query('SELECT * FROM orders WHERE shop_id=$1 ORDER BY created_at DESC,id DESC LIMIT 4',[auth.shopId]),
    getUserEntitlements(reqCtx.db,auth.userId,auth.shopId)
  ]);
  const todaySales = Number(today.rows[0].received || 0);
  const todayOrderValue = Number(today.rows[0].amount || 0);
  const todayCount = Number(today.rows[0].n);
  let totalOrderValue=0,paymentsReceived=0,codPendingAmount=0,deliveredOrders=0;
  let totalOrders = 0;
  let pendingMoney = 0;
  let unpaidCount = 0;
  let codPendingCount = 0;
  const statusCounts = { Unpaid: 0, Paid: 0, Packed: 0, Delivered: 0 };
  for (const row of grouped.rows) {
    const count = Number(row.n);
    totalOrders += count;
    totalOrderValue+=Number(row.amount);
    if(row.payment_status==='PAID')paymentsReceived+=Number(row.amount);
    if(row.payment_status==='UNPAID' && row.payment_method==='COD')codPendingAmount+=Number(row.amount);
    if(row.delivery_status==='DELIVERED')deliveredOrders+=count;
    statusCounts[toUiStatus(row.payment_status,row.delivery_status)] += count;
    if (row.payment_status === 'UNPAID') {
      pendingMoney += Number(row.amount);
      unpaidCount += count;
      if (row.payment_method === 'COD') codPendingCount += count;
    }
  }
  return {
    body: {
      totalOrderValue,paymentsReceived,codPendingAmount,deliveredOrders,
      todaySales,
      todayOrderValue,
      todayCount,
      pendingMoney,
      unpaidCount,
      codPendingCount,
      totalOrders,
      statusCounts,
      recentOrders: recent.rows.map(row => orderView(reqCtx.cfg,row)),
      entitlements
    }
  };
}

async function handleCustomers(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  if (reqCtx.method === 'POST') {
    const input = customerProfileSchema.parse(parseJsonBody(reqCtx));
    const id = crypto.randomUUID();
    const secret = protect(reqCtx.cfg, auth.shopId, id, input);
    try {
      const saved = await reqCtx.db.query(
        'INSERT INTO customers (id,shop_id,phone,private_data) VALUES ($1,$2,$3,$4) RETURNING id,shop_id,phone,private_data,created_at,updated_at',
        [id, auth.shopId, secret.phone, secret.data]
      );
      const profile = reveal(reqCtx.cfg, saved.rows[0]);
      return { statusCode: 201, body: { customer: { id, name: profile.customer_name, phone: profile.phone, address: profile.address || '', pincode: profile.pincode || '', orderCount: 0, totalSpent: 0, unpaidAmount: 0, lastOrderAt: null } } };
    } catch (error) {
      if (error.code === '23505') throw new AppError(409, 'DUPLICATE_CUSTOMER', 'A customer with this phone number already exists. Edit the existing profile instead.');
      throw error;
    }
  }

  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');

  const q = String(reqCtx.query.q || '').trim().toLowerCase();
  const [res, storedCustomers] = await Promise.all([reqCtx.db.query(
    'SELECT id, shop_id, private_data, customer_name, phone, total_price, payment_status, address, pincode, created_at FROM orders WHERE shop_id = $1 ORDER BY created_at DESC',
    [auth.shopId]
  ), reqCtx.db.query('SELECT id,shop_id,phone,private_data,created_at,updated_at FROM customers WHERE shop_id=$1 ORDER BY updated_at DESC',[auth.shopId])]);

  const byPhone = new Map();
  for (const stored of res.rows) {
    const row = reveal(reqCtx.cfg,stored);
    const key = row.phone || row.customer_name;
    const prev = byPhone.get(key);
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
    const price = Number(row.total_price) || 0;
    const unpaid = row.payment_status === 'UNPAID' ? price : 0;

    if (!prev) {
      byPhone.set(key, {
        name: row.customer_name,
        phone: row.phone,
        orderCount: 1,
        totalSpent: row.payment_status === 'PAID' ? price : 0,
        unpaidAmount: unpaid,
        lastAddress: row.address || '',
        pincode: row.pincode || '',
        lastOrderAt: createdAt.getTime()
      });
    } else {
      prev.orderCount += 1;
      if (row.payment_status === 'PAID') prev.totalSpent += price;
      prev.unpaidAmount += unpaid;
      if (!prev.lastAddress && row.address) prev.lastAddress = row.address;
    }
  }

  for (const stored of storedCustomers.rows) {
    const profile = reveal(reqCtx.cfg, stored);
    const existing = byPhone.get(profile.phone);
    if (existing) {
      existing.id = stored.id;
      existing.name = profile.customer_name;
      existing.lastAddress = profile.address || existing.lastAddress;
      existing.pincode = profile.pincode || existing.pincode;
    } else {
      byPhone.set(profile.phone, { id: stored.id, name: profile.customer_name, phone: profile.phone, orderCount: 0, totalSpent: 0, unpaidAmount: 0, lastAddress: profile.address || '', pincode: profile.pincode || '', lastOrderAt: null });
    }
  }

  let customers = Array.from(byPhone.values());
  if (q) {
    customers = customers.filter((c) =>
      `${c.name} ${c.phone} ${c.lastAddress} ${c.pincode}`.toLowerCase().includes(q)
    );
  }

  const limit = reqCtx.query.limit !== undefined ? Number(reqCtx.query.limit) : 50;
  const offset = reqCtx.query.offset !== undefined ? Number(reqCtx.query.offset) : 0;
  const total = customers.length;
  const paged = customers.slice(offset, offset + limit);

  return {
    body: {
      customers: paged,
      pagination: { total, limit, offset, hasMore: offset + paged.length < total }
    }
  };
}

async function handleCustomerById(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  const id = extractPathId(reqCtx, 'customers');
  if (!id) throw new AppError(400, 'MISSING_CUSTOMER_ID', 'Customer ID is required.');
  if (reqCtx.method !== 'PUT') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use PUT.');
  const input = customerProfileSchema.parse(parseJsonBody(reqCtx));
  const secret = protect(reqCtx.cfg, auth.shopId, id, input);
  try {
    const saved = await reqCtx.db.query(
      'UPDATE customers SET phone=$1,private_data=$2,updated_at=NOW() WHERE id=$3 AND shop_id=$4 RETURNING id,shop_id,phone,private_data',
      [secret.phone, secret.data, id, auth.shopId]
    );
    if (!saved.rows.length) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer profile not found.');
    const profile = reveal(reqCtx.cfg, saved.rows[0]);
    return { body: { customer: { id, name: profile.customer_name, phone: profile.phone, address: profile.address || '', pincode: profile.pincode || '' } } };
  } catch (error) {
    if (error.code === '23505') throw new AppError(409, 'DUPLICATE_CUSTOMER', 'Another customer profile already uses this phone number.');
    throw error;
  }
}

async function findReplay(db, auth, input, cfg) {
  const result = await db.query('SELECT * FROM orders WHERE shop_id=$1 AND client_order_id=$2',[auth.shopId,input.clientOrderId]);
  if (!result.rows.length) return null;
  const order = orderView(cfg,result.rows[0]);
  const expected = {...input, pincode:input.pincode || extractPincode(input.address) || '', sourceJobId:input.sourceJobId || null};
  if (Object.keys(expected).some(key => key !== 'paymentConfirmed' && order[key] !== expected[key])) {
    throw new AppError(409,'ORDER_REQUEST_CHANGED','An order already exists for this request. Check Orders before saving again.');
  }
  return {statusCode:200,body:{order,replayed:true,entitlements:await getUserEntitlements(db,auth.userId,auth.shopId)}};
}

async function saveCustomerProfile(db, cfg, shopId, profile) {
  const index = phoneIndex(cfg, shopId, profile.phone);
  const existing = await db.query('SELECT id FROM customers WHERE shop_id=$1 AND phone=$2', [shopId, index]);
  const id = existing.rows[0]?.id || crypto.randomUUID();
  const secret = protect(cfg, shopId, id, profile);
  if (existing.rows.length) {
    await db.query('UPDATE customers SET private_data=$1,updated_at=NOW() WHERE id=$2 AND shop_id=$3', [secret.data,id,shopId]);
  } else {
    await db.query('INSERT INTO customers (id,shop_id,phone,private_data) VALUES ($1,$2,$3,$4)', [id,shopId,secret.phone,secret.data]);
  }
  return id;
}

async function handleOrders(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  if (reqCtx.method === 'GET') {
    const statusFilter = String(reqCtx.query.status || 'All');
    const paymentFilter = String(reqCtx.query.payment || 'All');
    const fulfilmentFilter = String(reqCtx.query.fulfilment || 'All');
    const q = String(reqCtx.query.q || '').trim();
    const params = [auth.shopId];
    const clauses = ['shop_id = $1'];

    if (statusFilter === 'Unpaid') {
      clauses.push("payment_status = 'UNPAID'");
    } else if (statusFilter === 'Paid') {
      clauses.push("payment_status = 'PAID'");
    } else if (statusFilter === 'Packed') {
      clauses.push("delivery_status = 'PACKED'");
    } else if (statusFilter === 'Delivered') {
      clauses.push("delivery_status = 'DELIVERED'");
    }

    if (paymentFilter === 'Unpaid') {
      clauses.push("payment_status = 'UNPAID'");
    } else if (paymentFilter === 'Paid') {
      clauses.push("payment_status = 'PAID'");
    } else if (paymentFilter === 'COD Pending') {
      clauses.push("payment_method = 'COD' AND payment_status = 'UNPAID'");
    }

    if (fulfilmentFilter === 'Pending') {
      clauses.push("delivery_status = 'PENDING'");
    } else if (fulfilmentFilter === 'Packed') {
      clauses.push("delivery_status = 'PACKED'");
    } else if (fulfilmentFilter === 'Delivered') {
      clauses.push("delivery_status = 'DELIVERED'");
    }

    const limit = reqCtx.query.limit !== undefined ? Number(reqCtx.query.limit) : 50;
    const offset = reqCtx.query.offset !== undefined ? Number(reqCtx.query.offset) : 0;
    const whereSql = clauses.join(' AND ');
    const exactPhone = /^[6-9]\d{9}$/.test(q);

    if (exactPhone) {
      params.push(phoneIndex(reqCtx.cfg, auth.shopId, q), q);
      clauses.push(`(phone = $${params.length - 1} OR phone = $${params.length})`);
    }

    const fullWhere = clauses.join(' AND ');
    if (!q || exactPhone) {
      const limParam = `$${params.length + 1}`;
      const offParam = `$${params.length + 2}`;
      const [countRes, ordersRes, entitlements] = await Promise.all([
        reqCtx.db.query(`SELECT COUNT(*)::int AS total FROM orders WHERE ${fullWhere}`, params),
        reqCtx.db.query(`SELECT * FROM orders WHERE ${fullWhere} ORDER BY created_at DESC, id DESC LIMIT ${limParam} OFFSET ${offParam}`, [...params, limit, offset]),
        getUserEntitlements(reqCtx.db, auth.userId, auth.shopId)
      ]);
      const total = Number(countRes.rows[0]?.total || 0);
      const orders = ordersRes.rows.map((row) => orderView(reqCtx.cfg, row));
      return {
        body: {
          orders,
          pagination: { total, limit, offset, hasMore: offset + orders.length < total },
          entitlements
        }
      };
    }

    const [ordersRes, entitlements] = await Promise.all([
      reqCtx.db.query(`SELECT * FROM orders WHERE ${whereSql} ORDER BY created_at DESC, id DESC`, params),
      getUserEntitlements(reqCtx.db, auth.userId, auth.shopId)
    ]);

    const matched = ordersRes.rows
      .map((row) => orderView(reqCtx.cfg, row))
      .filter((o) =>
        [o.name, o.phone, o.item, o.address, o.orderCode, o.pincode].some((value) =>
          value.toLowerCase().includes(q.toLowerCase())
        )
      );
    const orders = matched.slice(offset, offset + limit);

    return {
      body: {
        orders,
        pagination: { total: matched.length, limit, offset, hasMore: offset + orders.length < matched.length },
        entitlements
      }
    };
  }

  if (reqCtx.method === 'POST') {
    const input = orderCreateSchema.parse(parseJsonBody(reqCtx));
    try {
      return await withShopLock(reqCtx.db, auth.shopId, tx => createOrder(tx, auth, input, reqCtx.cfg));
    } catch (error) {
      if (error.code !== '23505') throw error;
      const replay = await findReplay(reqCtx.db, auth, input, reqCtx.cfg);
      if (!replay) throw error;
      return replay;
    }
  }

  throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
}

async function createOrder(tx, auth, input, cfg) {
  const replay = await findReplay(tx,auth,input,cfg);
  if (replay) return replay;
  await assertCanCreateOrder(tx, auth.userId, auth.shopId, 1);

  const paymentMethod = toDbPaymentMethod(input.paymentType);
  const { paymentStatus, deliveryStatus } = toDbStatuses(input.status, paymentMethod, 'UNPAID');

  if (paymentStatus === 'PAID' && !input.paymentConfirmed) {
    throw new AppError(
      400,
      'PAYMENT_CONFIRMATION_REQUIRED',
      'Please confirm: Did you see the money in your bank or UPI app?'
    );
  }

  if (input.sourceJobId) {
    const jobRes = await tx.query(
      'SELECT id FROM extraction_jobs WHERE id = $1 AND shop_id = $2',
      [input.sourceJobId, auth.shopId]
    );
    if (jobRes.rows.length === 0) {
      throw new AppError(404, 'EXTRACTION_JOB_NOT_FOUND', 'Extraction job not found for this shop.');
    }
  }

  const id = crypto.randomUUID();
  const secret = protect(cfg,auth.shopId,id,input);
  await saveCustomerProfile(tx, cfg, auth.shopId, input);
  const orderCode = generateOrderCode();

  const insertRes = await tx.query(
    `INSERT INTO orders (
      id, shop_id, order_code, client_order_id, customer_name, phone, product_name, size,
      quantity, total_price, address, pincode, payment_method, payment_status, delivery_status, source_job_id, private_data
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
    RETURNING *`,
    [
      id,
      auth.shopId,
      orderCode,
      input.clientOrderId,
      '',
      secret.phone,
      input.item,
      input.size || null,
      input.quantity,
      input.price,
      null,
      null,
      paymentMethod,
      paymentStatus,
      deliveryStatus,
      input.sourceJobId || null,
      secret.data
    ]
  );

  const entitlements = await getUserEntitlements(tx, auth.userId, auth.shopId);
  return {
    statusCode: 201,
    body: {
      order: orderView(cfg,insertRes.rows[0]),
      entitlements
    }
  };
}

async function handleOrderById(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const orderId = extractPathId(reqCtx, 'orders');
  if (!orderId) throw new AppError(400, 'MISSING_ORDER_ID', 'Order ID is required.');

  const existingRes = await reqCtx.db.query(
    'SELECT * FROM orders WHERE id = $1 AND shop_id = $2',
    [orderId, auth.shopId]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  }

  if (reqCtx.method === 'GET') {
    return { body: { order: orderView(reqCtx.cfg,existing) } };
  }

  if (reqCtx.method === 'PUT') {
    const input = orderUpdateSchema.parse(parseJsonBody(reqCtx));
    const currentUpdatedAt = existing.updated_at ? new Date(existing.updated_at).getTime() : 0;
    if (input.expectedUpdatedAt !== undefined && Math.abs(currentUpdatedAt - input.expectedUpdatedAt) > 1000) {
      throw new AppError(409, 'ORDER_CONFLICT', 'This order was updated elsewhere. Refreshing latest details.');
    }
    const paymentMethod = toDbPaymentMethod(input.paymentType);
    const target = toDbStatuses(input.status, paymentMethod, existing.payment_status);

    if ((existing.payment_status === 'UNPAID' || paymentMethod !== existing.payment_method || input.price !== Number(existing.total_price)) && target.paymentStatus === 'PAID' && !input.paymentConfirmed) {
      throw new AppError(
        400,
        'PAYMENT_CONFIRMATION_REQUIRED',
        'Please confirm: Did you see the money in your bank or UPI app?'
      );
    }

    const secret = protect(reqCtx.cfg,auth.shopId,existing.id,input);
    const updatedRes = await withShopLock(reqCtx.db, auth.shopId, async tx => {
      await saveCustomerProfile(tx, reqCtx.cfg, auth.shopId, input);
      return tx.query(
        `UPDATE orders
         SET customer_name = $1, phone = $2, product_name = $3, size = $4, quantity = $5,
             total_price = $6, address = $7, pincode = $8, payment_method = $9,
             payment_status = $10, delivery_status = $11, private_data = $14, updated_at = NOW()
         WHERE id = $12 AND shop_id = $13
         RETURNING *`,
        ['', secret.phone, input.item, input.size || null, input.quantity, input.price, null, null,
          paymentMethod, target.paymentStatus, target.deliveryStatus, existing.id, auth.shopId, secret.data]
      );
    });

    return { body: { order: orderView(reqCtx.cfg,updatedRes.rows[0]) } };
  }

  if (reqCtx.method === 'DELETE') {
    await reqCtx.db.query('DELETE FROM orders WHERE id = $1 AND shop_id = $2', [existing.id, auth.shopId]);
    const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
    return { body: { deletedId: existing.id, entitlements } };
  }

  throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET, PUT, or DELETE.');
}

async function handleOrderStatus(reqCtx) {
  if (reqCtx.method !== 'PATCH') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use PATCH.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const orderId = extractPathId(reqCtx, 'orders');
  if (!orderId) throw new AppError(400, 'MISSING_ORDER_ID', 'Order ID is required.');

  const input = orderStatusSchema.parse(parseJsonBody(reqCtx));
  const existingRes = await reqCtx.db.query(
    'SELECT * FROM orders WHERE id = $1 AND shop_id = $2',
    [orderId, auth.shopId]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
  }
  const currentUpdatedAt = existing.updated_at ? new Date(existing.updated_at).getTime() : 0;
  if (input.expectedUpdatedAt !== undefined && Math.abs(currentUpdatedAt - input.expectedUpdatedAt) > 1000) {
    throw new AppError(409, 'ORDER_CONFLICT', 'This order was updated elsewhere. Refreshing latest details.');
  }

  const target = toDbStatuses(input.status, existing.payment_method, existing.payment_status);
  if (existing.payment_method === 'COD' && input.status === 'Paid') {
    target.deliveryStatus = existing.delivery_status;
  }
  if (existing.payment_status === 'UNPAID' && target.paymentStatus === 'PAID' && !input.paymentConfirmed) {
    throw new AppError(
      400,
      'PAYMENT_CONFIRMATION_REQUIRED',
      'Please confirm: Did you see the money in your bank or UPI app?'
    );
  }

  const updatedRes = await reqCtx.db.query(
    `UPDATE orders SET payment_status = $1, delivery_status = $2, updated_at = NOW()
     WHERE id = $3 AND shop_id = $4 RETURNING *`,
    [target.paymentStatus, target.deliveryStatus, existing.id, auth.shopId]
  );

  return { body: { order: orderView(reqCtx.cfg,updatedRes.rows[0]) } };
}

async function handleImportOrders(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const input = importOrdersSchema.parse(parseJsonBody(reqCtx));
  if (input.orders.length === 0) {
    const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
    return { body: { importedCount: 0, skippedDuplicates: 0, orders: [], entitlements } };
  }

  const createdRows = await withShopLock(reqCtx.db, auth.shopId, async tx => {
    const existingRes = await tx.query(
      'SELECT client_order_id FROM orders WHERE shop_id = $1 AND client_order_id IN (' +
        input.orders.map((_,i) => '$'+(i+2)).join(',') + ')',
      [auth.shopId, ...input.orders.map(item => item.clientOrderId)]
    );
    const existingSet = new Set(existingRes.rows.map((r) => r.client_order_id));

    const seenPayload = new Set();
    const uniqueToInsert = [];
    for (const item of input.orders) {
      if (existingSet.has(item.clientOrderId) || seenPayload.has(item.clientOrderId)) continue;
      seenPayload.add(item.clientOrderId);
      uniqueToInsert.push(item);
    }

    if (!input.paymentConfirmed && uniqueToInsert.some(item => item.paymentType === 'Online/UPI' && item.status !== 'Unpaid')) {
      throw new AppError(400,'PAYMENT_CONFIRMATION_REQUIRED','Did you see the money in your bank or UPI app?');
    }
    if (uniqueToInsert.length > 0) {
      await assertCanCreateOrder(tx, auth.userId, auth.shopId, uniqueToInsert.length);
    }

    const out = [];
    for (const item of uniqueToInsert) {
      const paymentMethod = toDbPaymentMethod(item.paymentType);
      const statuses = toDbStatuses(item.status, paymentMethod, item.paymentStatus || 'UNPAID');
      const createdAt = item.createdAt != null ? new Date(item.createdAt) : new Date();
      const orderCode = item.clientOrderId.startsWith('ORD-') ? item.clientOrderId : generateOrderCode();
      const id = crypto.randomUUID();
      const secret = protect(reqCtx.cfg,auth.shopId,id,item);
      await saveCustomerProfile(tx, reqCtx.cfg, auth.shopId, item);
      const res = await tx.query(
        `INSERT INTO orders (
          id, shop_id, order_code, client_order_id, customer_name, phone, product_name, size,
          quantity, total_price, address, pincode, payment_method, payment_status, delivery_status, created_at, private_data
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (shop_id, client_order_id) DO NOTHING RETURNING *`,
        [
          id,
          auth.shopId,
          orderCode,
          item.clientOrderId,
          '',
          secret.phone,
          item.item,
          item.size || null,
          item.quantity,
          item.price,
          null,
          null,
          paymentMethod,
          statuses.paymentStatus,
          statuses.deliveryStatus,
          createdAt,
          secret.data
        ]
      );
      if (res.rows[0]) out.push(res.rows[0]);
    }
    return out;
  });

  const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
  return {
    statusCode: 201,
    body: {
      importedCount: createdRows.length,
      skippedDuplicates: input.orders.length - createdRows.length,
      orders: createdRows.map(row => orderView(reqCtx.cfg,row)),
      entitlements
    }
  };
}

async function handleExportOrdersCsv(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const res = await reqCtx.db.query('SELECT * FROM orders WHERE shop_id = $1 ORDER BY created_at DESC', [auth.shopId]);
  const headers = [
    'Order ID',
    'Date',
    'Customer Name',
    'Phone',
    'Product',
    'Size',
    'Quantity',
    'Price (INR)',
    'Payment Type',
    'Payment Status',
    'Status',
    'Address',
    'PIN Code'
  ];

  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of res.rows) {
    const o = orderView(reqCtx.cfg,row);
    lines.push(
      [
        o.orderCode,
        o.createdDate,
        o.name,
        o.phone,
        o.item,
        o.size,
        o.quantity,
        o.price,
        o.paymentType,
        o.paymentStatus,
        o.status,
        o.address,
        o.pincode
      ].map(escapeCsvCell).join(',')
    );
  }

  return {
    statusCode: 200,
    contentType: 'text/csv; charset=utf-8',
    headers: {
      'Content-Disposition': 'attachment; filename="shopdm-orders.csv"'
    },
    rawBody: lines.join('\r\n')
  };
}

module.exports = {
  handleShop,
  handleDashboardStats,
  handleCustomers,
  handleCustomerById,
  handleOrders,
  handleOrderById,
  handleOrderStatus,
  handleImportOrders,
  handleExportOrdersCsv
};
