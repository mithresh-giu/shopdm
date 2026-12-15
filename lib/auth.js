const { SESSION_COOKIE_NAME, parseCookies, verifySessionJwt } = require('./crypto');
const { AppError } = require('./errors');

// Only the embedded, loopback-only development server supplies localMail.
// This grants local access without claiming the mailbox was verified.
function localSeller(cfg, user) {
  return cfg.localMail === true && !cfg.isProduction && !cfg.databaseUrl &&
    !cfg.emailApiKey && user.role === 'USER' && user.email !== cfg.adminEmail;
}

async function authenticateRequest(db, reqCtx, cfg) {
  const cookieHeader = reqCtx.headers.cookie || reqCtx.headers.Cookie || '';
  const cookies = parseCookies(cookieHeader);
  const token = cookies[SESSION_COOKIE_NAME];

  if (!token) {
    throw new AppError(401, 'UNAUTHORIZED', 'Please sign in to continue.');
  }

  let payload;
  try {
    payload = verifySessionJwt(token, cfg);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'SESSION_EXPIRED', 'Session expired. Please sign in again.');
  }

  const res = await db.query(
    `SELECT a.mfa, u.id, u.name, u.email, u.email_verified, u.role, u.status, u.plan_code, u.is_founding_user,
            u.two_factor_enabled, u.two_factor_method, u.phone_data, u.phone_verified,
            s.id AS shop_id, s.shop_name, s.upi_id
     FROM users u
     JOIN shops s ON s.user_id = u.id
     JOIN auth_sessions a ON a.user_id = u.id WHERE u.id = $1 AND a.id = $2 AND a.expires_at > NOW()`,
    [payload.userId, payload.sid]
  );

  const user = res.rows[0];
  if (!user) {
    throw new AppError(401, 'ACCOUNT_NOT_FOUND', 'Account does not exist.');
  }
  // The optional browser precondition can only reject an operation. Identity comes from the session.
  const expectedShop = reqCtx.headers['x-shopdm-shop'];
  if (expectedShop && expectedShop !== user.shop_id) {
    throw new AppError(409,'SHOP_CHANGED','Your active shop changed. Reload before continuing.');
  }
  if (user.status === 'SUSPENDED') {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended by an administrator.');
  }
  if (!user.email_verified && !localSeller(cfg,user)) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email address before accessing your shop.');
  }

  if ((user.role === 'ADMIN' && user.email !== cfg.adminEmail) ||
      ((user.role === 'ADMIN' || user.email === cfg.adminEmail || user.two_factor_enabled) && !user.mfa)) {
    throw new AppError(401,'MFA_REQUIRED','Sign in again with email verification.');
  }
  return {
    sessionId: payload.sid,
    mfa: user.mfa,
    userId: user.id,
    shopId: user.shop_id,
    email: user.email,
    name: user.name,
    role: user.role,
    planCode: user.plan_code,
    isFoundingUser: Boolean(user.is_founding_user),
    twoFactorEnabled: Boolean(user.two_factor_enabled),
    twoFactorMethod: user.two_factor_method || 'EMAIL',
    phoneData: user.phone_data || null,
    phoneVerified: Boolean(user.phone_verified),
    shopName: user.shop_name,
    upiId: user.upi_id || ''
  };
}

function assertAdmin(auth) {
  if (!auth || !auth.mfa || auth.role !== 'ADMIN') {
    throw new AppError(403, 'FORBIDDEN_ADMIN_ONLY', 'Administrator privileges required.');
  }
}

module.exports = { authenticateRequest, assertAdmin, localSeller };
