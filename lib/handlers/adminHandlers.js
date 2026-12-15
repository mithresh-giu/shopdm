const { AppError } = require('../errors');
const { authenticateRequest, assertAdmin } = require('../auth');
const { timingSafeEqualStr } = require('../crypto');
const { getIstDayBoundsUtc, getSystemFlags } = require('../plans');
const { logAdminAction } = require('../audit');
const { parseJsonBody, extractPathId } = require('../http');
const { adminClaimSchema, adminUserActionSchema, adminSettingsSchema } = require('../validation');

async function handleClaimAdmin(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  if (!reqCtx.cfg.adminEmail || !reqCtx.cfg.adminSetupToken) {
    throw new AppError(
      503,
      'ADMIN_NOT_CONFIGURED',
      'Set ADMIN_EMAIL and ADMIN_SETUP_TOKEN in environment variables to claim admin access.'
    );
  }

  const input = adminClaimSchema.parse(parseJsonBody(reqCtx));

  if (auth.email.toLowerCase() !== reqCtx.cfg.adminEmail) {
    throw new AppError(403, 'FORBIDDEN_ADMIN_EMAIL', 'Only the configured ADMIN_EMAIL can claim admin privileges.');
  }

  if (!auth.mfa) throw new AppError(403,'MFA_REQUIRED','Verify your email code first.');
  await require('../rateLimit').enforceRateLimit(reqCtx.db,{scope:'claim',identifier:auth.userId,max:5,windowSeconds:900});
  if (!timingSafeEqualStr(input.setupToken, reqCtx.cfg.adminSetupToken)) {
    throw new AppError(403, 'INVALID_SETUP_TOKEN', 'Invalid admin setup token.');
  }

  const existingAdmin = await reqCtx.db.query("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1");
  if (existingAdmin.rows.length > 0) {
    throw new AppError(409, 'ADMIN_ALREADY_CLAIMED', 'An administrator account has already been set up.');
  }

  await reqCtx.db.query(
    `UPDATE users SET role = 'ADMIN', two_factor_enabled = TRUE, plan_code = 'PRO', updated_at = NOW() WHERE id = $1`,
    [auth.userId]
  );

  await logAdminAction(reqCtx.db, {
    adminUserId: auth.userId,
    action: 'CLAIM_INITIAL_ADMIN',
    targetType: 'user',
    targetId: auth.userId,
    details: {}
  });


  return {
    body: { ok: true, role: 'ADMIN' }
  };
}

async function handleAdminOverview(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  assertAdmin(auth);

  const { startUtc, endUtc } = getIstDayBoundsUtc();
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  const [usersRes, ordersRes, aiTotalRes, aiTodayRes, errCountRes, plansRes, flags] = await Promise.all([
    reqCtx.db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_founding_user = TRUE)::int AS founding,
              COUNT(*) FILTER (WHERE status = 'SUSPENDED')::int AS suspended
       FROM users`
    ),
    reqCtx.db.query('SELECT created_at FROM orders WHERE created_at >= $1 ORDER BY created_at DESC', [fourteenDaysAgo]),
    reqCtx.db.query("SELECT COUNT(*)::int AS total FROM extraction_jobs WHERE extraction_status = 'COMPLETED'"),
    reqCtx.db.query(
      "SELECT COUNT(*)::int AS today FROM extraction_jobs WHERE extraction_status != 'FAILED' AND created_at >= $1 AND created_at < $2",
      [startUtc, endUtc]
    ),
    reqCtx.db.query('SELECT COUNT(*)::int AS cnt FROM error_logs WHERE created_at >= $1', [startUtc]),
    reqCtx.db.query('SELECT code, name, monthly_order_limit, daily_ai_limit, price_inr FROM plans ORDER BY price_inr ASC, code ASC'),
    getSystemFlags(reqCtx.db)
  ]);

  const totalOrdersRes = await reqCtx.db.query('SELECT COUNT(*)::int AS total FROM orders');

  // Group recent orders by IST day in JS for full Postgres + pg-mem compatibility
  const dayBuckets = new Map();
  for (const row of ordersRes.rows) {
    const dt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
    const ist = new Date(dt.getTime() + 5.5 * 60 * 60 * 1000);
    const dayKey = ist.toISOString().slice(0, 10);
    dayBuckets.set(dayKey, (dayBuckets.get(dayKey) || 0) + 1);
  }
  const ordersPerDay = Array.from(dayBuckets.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, count]) => ({ date, count }));

  return {
    body: {
      totalUsers: Number(usersRes.rows[0]?.total || 0),
      foundingUsers: Number(usersRes.rows[0]?.founding || 0),
      suspendedUsers: Number(usersRes.rows[0]?.suspended || 0),
      totalOrders: Number(totalOrdersRes.rows[0]?.total || 0),
      ordersPerDay,
      aiExtractionsTotal: Number(aiTotalRes.rows[0]?.total || 0),
      aiExtractionsToday: Number(aiTodayRes.rows[0]?.today || 0),
      errorsToday: Number(errCountRes.rows[0]?.cnt || 0),
      plans: plansRes.rows.map((p) => ({
        code: p.code,
        name: p.name,
        monthlyOrderLimit: p.monthly_order_limit !== null ? Number(p.monthly_order_limit) : null,
        dailyAiLimit: Number(p.daily_ai_limit),
        priceInr: Number(p.price_inr)
      })),
      flags
    }
  };
}

async function handleAdminUsers(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  assertAdmin(auth);

  const q = String(reqCtx.query.q || '').trim();
  const params = [];
  let whereSql = '';
  if (q) {
    params.push(`%${q}%`);
    whereSql = 'WHERE u.name ILIKE $1 OR u.email ILIKE $1 OR s.shop_name ILIKE $1';
  }

  const [res, orderCountsRes, aiCountsRes] = await Promise.all([
    reqCtx.db.query(
      `SELECT u.id, u.name, u.email, u.email_verified, u.role, u.status, u.plan_code, u.is_founding_user, u.two_factor_enabled, u.created_at,
              s.id AS shop_id, s.shop_name, s.upi_id
       FROM users u
       JOIN shops s ON s.user_id = u.id
       ${whereSql}
       ORDER BY u.created_at DESC`,
      params
    ),
    reqCtx.db.query('SELECT shop_id, COUNT(*)::int AS cnt FROM orders GROUP BY shop_id'),
    reqCtx.db.query('SELECT shop_id, COUNT(*)::int AS cnt FROM extraction_jobs GROUP BY shop_id')
  ]);

  const orderCountByShop = new Map(orderCountsRes.rows.map((r) => [r.shop_id, Number(r.cnt || 0)]));
  const aiCountByShop = new Map(aiCountsRes.rows.map((r) => [r.shop_id, Number(r.cnt || 0)]));

  return {
    body: {
      users: res.rows.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        emailVerified: Boolean(u.email_verified),
        role: u.role,
        status: u.status,
        planCode: u.plan_code,
        isFoundingUser: Boolean(u.is_founding_user),
        twoFactorEnabled: Boolean(u.two_factor_enabled),
        shopId: u.shop_id,
        shopName: u.shop_name,
        upiId: u.upi_id || '',
        orderCount: orderCountByShop.get(u.shop_id) || 0,
        aiCount: aiCountByShop.get(u.shop_id) || 0,
        createdAt: u.created_at
      }))
    }
  };
}

async function handleAdminUserAction(reqCtx) {
  if (reqCtx.method !== 'PATCH' && reqCtx.method !== 'POST' && reqCtx.method !== 'DELETE') {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use PATCH or POST.');
  }
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  assertAdmin(auth);

  const targetUserId = extractPathId(reqCtx, 'users');
  if (!targetUserId) throw new AppError(400, 'MISSING_USER_ID', 'User ID is required.');

  const input = adminUserActionSchema.parse(parseJsonBody(reqCtx));
  const targetRes = await reqCtx.db.query('SELECT id, email, role, status, plan_code FROM users WHERE id = $1', [targetUserId]);
  const target = targetRes.rows[0];
  if (!target) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');

  if (input.action === 'delete') {
    if (target.id === auth.userId) {
      throw new AppError(400, 'CANNOT_DELETE_SELF', 'You cannot delete your own active admin account from here.');
    }
    await reqCtx.db.query('DELETE FROM users WHERE id = $1', [target.id]);
    await logAdminAction(reqCtx.db, {
      adminUserId: auth.userId,
      action: 'DELETE_USER',
      targetType: 'user',
      targetId: target.id,
      details: {}
    });
    return { body: { ok: true, action: 'delete', userId: target.id } };
  }

  if (input.action === 'suspend') {
    if (target.id === auth.userId) throw new AppError(400, 'CANNOT_SUSPEND_SELF', 'Cannot suspend yourself.');
    await reqCtx.db.withTransaction(async tx => {
      await tx.query("UPDATE users SET status = 'SUSPENDED', updated_at = NOW() WHERE id = $1", [target.id]);
      await tx.query('DELETE FROM auth_sessions WHERE user_id=$1',[target.id]);
    });
    await logAdminAction(reqCtx.db, {
      adminUserId: auth.userId,
      action: 'SUSPEND_USER',
      targetType: 'user',
      targetId: target.id,
      details: {}
    });
    return { body: { ok: true, userId: target.id, status: 'SUSPENDED' } };
  }

  if (input.action === 'restore') {
    await reqCtx.db.query("UPDATE users SET status = 'ACTIVE', updated_at = NOW() WHERE id = $1", [target.id]);
    await logAdminAction(reqCtx.db, {
      adminUserId: auth.userId,
      action: 'RESTORE_USER',
      targetType: 'user',
      targetId: target.id,
      details: {}
    });
    return { body: { ok: true, userId: target.id, status: 'ACTIVE' } };
  }

  if (input.action === 'set_plan' || input.action === 'reset_plan') {
    const flags = await getSystemFlags(reqCtx.db);
    const nextPlan = input.action === 'reset_plan'
      ? (flags.freeLaunchMode ? 'FREE_LAUNCH' : 'FREE')
      : (input.planCode || 'FREE');

    await reqCtx.db.query('UPDATE users SET plan_code = $1, updated_at = NOW() WHERE id = $2', [nextPlan, target.id]);
    await logAdminAction(reqCtx.db, {
      adminUserId: auth.userId,
      action: input.action === 'reset_plan' ? 'RESET_PLAN' : 'SET_PLAN',
      targetType: 'user',
      targetId: target.id,
      details: { previousPlan: target.plan_code, nextPlan }
    });
    return { body: { ok: true, userId: target.id, planCode: nextPlan } };
  }

  throw new AppError(400, 'INVALID_ACTION', 'Unknown admin action.');
}

async function handleAdminSettings(reqCtx) {
  if (reqCtx.method !== 'PUT' && reqCtx.method !== 'POST') {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use PUT.');
  }
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  assertAdmin(auth);

  const input = adminSettingsSchema.parse(parseJsonBody(reqCtx));

  await reqCtx.db.withTransaction(async (tx) => {
    if (typeof input.freeLaunchMode === 'boolean') {
      await tx.query(
        'UPDATE feature_flags SET enabled = $1, updated_at = NOW() WHERE key = $2',
        [input.freeLaunchMode, 'free_launch_mode']
      );
    }
    if (typeof input.aiEnabled === 'boolean') {
      await tx.query(
        'UPDATE feature_flags SET enabled = $1, updated_at = NOW() WHERE key = $2',
        [input.aiEnabled, 'ai_enabled']
      );
    }
    if (typeof input.announcementText === 'string') {
      const enabled = input.announcementText.trim().length > 0;
      await tx.query(
        'UPDATE feature_flags SET enabled = $1, value_json = $2::jsonb, updated_at = NOW() WHERE key = $3',
        [enabled, JSON.stringify({ text: input.announcementText.trim() }), 'announcement_banner']
      );
    }
    if (Array.isArray(input.plans)) {
      for (const p of input.plans) {
        await tx.query(
          'UPDATE plans SET monthly_order_limit = $1, daily_ai_limit = $2, updated_at = NOW() WHERE code = $3',
          [p.monthlyOrderLimit, p.dailyAiLimit, p.code]
        );
      }
    }
  });

  await logAdminAction(reqCtx.db, {
    adminUserId: auth.userId,
    action: 'UPDATE_SYSTEM_SETTINGS',
    targetType: 'settings',
    details: input
  });

  const flags = await getSystemFlags(reqCtx.db);
  return { body: { ok: true, flags } };
}

async function handleAdminLogs(reqCtx) {
  if (reqCtx.method !== 'GET') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  assertAdmin(auth);

  const [auditRes, errorRes] = await Promise.all([
    reqCtx.db.query(
      `SELECT l.id, l.action, l.target_type, l.target_id, l.details, l.created_at, u.email AS admin_email
       FROM admin_audit_logs l
       LEFT JOIN users u ON u.id = l.admin_user_id
       ORDER BY l.created_at DESC
       LIMIT 50`
    ),
    reqCtx.db.query(
      `SELECT id, endpoint, error_code, message, user_id, created_at
       FROM error_logs
       ORDER BY created_at DESC
       LIMIT 50`
    )
  ]);

  return {
    body: {
      auditLogs: auditRes.rows,
      errorLogs: errorRes.rows
    }
  };
}

module.exports = {
  handleClaimAdmin,
  handleAdminOverview,
  handleAdminUsers,
  handleAdminUserAction,
  handleAdminSettings,
  handleAdminLogs
};
