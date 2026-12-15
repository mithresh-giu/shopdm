const { AppError } = require('./errors');

// All order and AI reservations for one shop serialize until their insert commits.
async function withShopLock(db, shopId, fn) {
  return db.withTransaction(async tx => {
    const { rows } = await tx.query('SELECT id FROM shops WHERE id = $1 FOR UPDATE', [shopId]);
    if (!rows.length) throw new AppError(404,'SHOP_NOT_FOUND','Shop no longer exists.');
    return fn(tx);
  });
}

function getMonthBoundsUtc(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return { start, end, monthKey };
}

function getIstDayBoundsUtc(now = new Date()) {
  const offset = 5.5 * 60 * 60 * 1000;
  const ist = new Date(now.getTime() + offset);
  const startUtc = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - offset);
  const endUtc = new Date(startUtc.getTime() + 24 * 60 * 60 * 1000);
  return { startUtc, endUtc };
}

async function getSystemFlags(db) {
  const res = await db.query('SELECT key, enabled, value_json FROM feature_flags');
  const flags = {
    freeLaunchMode: true,
    aiEnabled: true,
    announcementBanner: ''
  };
  for (const row of res.rows) {
    if (row.key === 'free_launch_mode') flags.freeLaunchMode = Boolean(row.enabled);
    if (row.key === 'ai_enabled') flags.aiEnabled = Boolean(row.enabled);
    if (row.key === 'announcement_banner') {
      flags.announcementBanner = row.enabled && row.value_json?.text ? String(row.value_json.text) : '';
    }
  }
  return flags;
}

async function getUserEntitlements(db, userId, shopId, now = new Date()) {
  const { start: monthStart, end: monthEnd, monthKey } = getMonthBoundsUtc(now);
  const { startUtc: dayStart, endUtc: dayEnd } = getIstDayBoundsUtc(now);

  const [userRes, flags, monthlyRes, dailyAiRes] = await Promise.all([
    db.query(
      `SELECT u.plan_code, u.is_founding_user, p.name AS plan_name, p.monthly_order_limit, p.daily_ai_limit, p.price_inr, p.features_json
       FROM users u
       JOIN plans p ON p.code = u.plan_code
       WHERE u.id = $1`,
      [userId]
    ),
    getSystemFlags(db),
    db.query(
      'SELECT COUNT(*)::int AS cnt FROM orders WHERE shop_id = $1 AND created_at >= $2 AND created_at < $3',
      [shopId, monthStart, monthEnd]
    ),
    db.query(
      `SELECT COUNT(*)::int AS cnt FROM extraction_jobs
       WHERE shop_id = $1 AND extraction_status != 'FAILED' AND created_at >= $2 AND created_at < $3`,
      [shopId, dayStart, dayEnd]
    )
  ]);

  const userPlan = userRes.rows[0];
  if (!userPlan) throw new AppError(401,'PLAN_NOT_FOUND','Sign in again to load your plan.');
  const effectivePlanCode = flags.freeLaunchMode ? 'FREE_LAUNCH'
    : (userPlan.plan_code === 'FREE_LAUNCH' ? 'FREE' : userPlan.plan_code);
  const plan = effectivePlanCode === userPlan.plan_code ? userPlan :
    (await db.query('SELECT name AS plan_name, monthly_order_limit, daily_ai_limit, price_inr FROM plans WHERE code=$1',
      [effectivePlanCode])).rows[0];
  if (!plan) throw new AppError(503,'PLAN_UNAVAILABLE','Plan settings are unavailable.');
  const monthlyOrderLimit = flags.freeLaunchMode || plan.monthly_order_limit === null
    ? null : Number(plan.monthly_order_limit);
  const dailyAiLimit = Number(plan.daily_ai_limit);

  const monthlyOrderCount = Number(monthlyRes.rows[0]?.cnt || 0);
  const dailyAiCount = Number(dailyAiRes.rows[0]?.cnt || 0);
  const canCreateOrder = monthlyOrderLimit === null || monthlyOrderCount < monthlyOrderLimit;
  const canRunAi = flags.aiEnabled && dailyAiCount < dailyAiLimit;

  return {
    freeLaunchMode: flags.freeLaunchMode,
    aiEnabled: flags.aiEnabled,
    announcementBanner: flags.announcementBanner,
    planCode: effectivePlanCode,
    assignedPlanCode: userPlan.plan_code,
    planName: plan.plan_name,
    isFoundingUser: Boolean(userPlan.is_founding_user),
    priceInrPerMonth: flags.freeLaunchMode ? 0 : Number(plan.price_inr || 0),
    month: monthKey,
    monthlyOrderCount,
    monthlyOrderLimit,
    canCreateOrder,
    dailyAiCount,
    dailyAiLimit,
    canRunAi,
    hideUpgrades: flags.freeLaunchMode
  };
}

async function assertCanCreateOrder(db, userId, shopId, additionalCount = 1) {
  const ent = await getUserEntitlements(db, userId, shopId);
  if (ent.monthlyOrderLimit === null) {
    return ent;
  }
  if (ent.monthlyOrderCount + additionalCount > ent.monthlyOrderLimit) {
    throw new AppError(
      403,
      'PLAN_LIMIT_REACHED',
      `Your ${ent.planName} plan allows ${ent.monthlyOrderLimit} orders per month (${ent.monthlyOrderCount}/${ent.monthlyOrderLimit} used).`,
      { entitlements: ent }
    );
  }
  return ent;
}

async function assertCanRunAi(db, userId, shopId) {
  const ent = await getUserEntitlements(db, userId, shopId);
  if (!ent.aiEnabled) {
    throw new AppError(
      503,
      'AI_DISABLED',
      'AI extraction is temporarily turned off by the administrator. Please fill the order form manually.'
    );
  }
  if (ent.dailyAiCount >= ent.dailyAiLimit) {
    throw new AppError(
      429,
      'DAILY_AI_LIMIT_REACHED',
      `Daily AI limit reached (${ent.dailyAiCount}/${ent.dailyAiLimit} today). You can still add orders manually.`
    );
  }
  return ent;
}

module.exports = {
  withShopLock,
  getMonthBoundsUtc,
  getIstDayBoundsUtc,
  getSystemFlags,
  getUserEntitlements,
  assertCanCreateOrder,
  assertCanRunAi
};
