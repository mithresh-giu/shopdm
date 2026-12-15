const crypto = require('crypto');
const { AppError } = require('../errors');
const {
  hashPassword,
  verifyPassword,
  hashToken,
  generateRandomToken,
  generateNumericCode,
  timingSafeEqualStr,
  signTwoFactorChallenge,
  verifyTwoFactorChallenge,

} = require('../crypto');
const { authenticateRequest, localSeller } = require('../auth');
const { enforceRateLimit } = require('../rateLimit');
const { createEmailService } = require('../email');
const { getSystemFlags, getUserEntitlements } = require('../plans');
const { parseJsonBody } = require('../http');
const { logAdminAction } = require('../audit');
const {
  registerSchema,
  loginSchema,
  verifyEmailSchema,
  emailOnlySchema,
  resetPasswordSchema,
  twoFactorVerifySchema,
  twoFactorToggleSchema,
  deleteAccountSchema
} = require('../validation');

const sessions = require('../sessions');
const {verifyGoogle,invalidGoogle} = require('../google');
function mailMessage(ctx, message) {
  if (!ctx.cfg.localMail) return message;
  return process.platform === 'win32'
    ? 'Local mode. Press Win + R, open %LOCALAPPDATA%\\ShopDM\\inbox.html and refresh for your link or code.'
    : 'Local mode. Open ~/.local/share/ShopDM/inbox.html and refresh for your link or code.';
}
async function completeLogin(ctx,user,mfa,rememberMe=true) {
  const cookies = await sessions.issue(ctx,user,mfa,rememberMe);
  try {
    await getEmailClient(ctx).sendLoginAlert({to:user.email,toName:user.name,cfg:ctx.cfg});
  } catch {
    console.warn(JSON.stringify({event:'login_alert_failed'}));
  }
  return cookies;
}
async function consume(tx,id) {
  const result = await tx.query('UPDATE email_tokens SET used_at=NOW() WHERE id=$1 AND used_at IS NULL AND expires_at>NOW() AND attempts<5 RETURNING id',[id]);
  if (!result.rows.length) throw new AppError(401,'INVALID_TOKEN','This code has expired or was already used.');
}
function getEmailClient(reqCtx) {
  return reqCtx.deps?.emailService || createEmailService();
}

async function handleHealth(reqCtx) {
  let dbConnected = false;
  let databaseError = null;
  let flags = { freeLaunchMode: true, aiEnabled: true, announcementBanner: '' };
  try {
    await reqCtx.db.query('SELECT 1');
    dbConnected = true;
    flags = await getSystemFlags(reqCtx.db);
  } catch (err) {
    dbConnected = false;
    const code = err?.code === 'DATABASE_CONFIGURATION'
      ? 'DATABASE_CONFIGURATION'
      : (err?.code === 'DATABASE_NOT_CONFIGURED' || !reqCtx.cfg.databaseUrl)
        ? 'DATABASE_NOT_CONFIGURED'
        : 'DATABASE_UNAVAILABLE';
    const messages = {
      DATABASE_NOT_CONFIGURED: 'Netlify Database is not configured for this site. Enable it under Data & Storage → Database.',
      DATABASE_CONFIGURATION: 'Production PostgreSQL connection settings are invalid.',
      DATABASE_UNAVAILABLE: 'Production PostgreSQL could not be reached. Check the hosted database connection and status.'
    };
    databaseError = { code, message: messages[code] };
  }

  return {
    statusCode: dbConnected ? 200 : 503,
    body: {
      status: dbConnected ? 'ok' : 'unavailable',
      dbConnected,
      ...(databaseError ? { error: databaseError } : {}),
      googleClientId: reqCtx.cfg.googleClientId || '',
      aiConfigured: Boolean(reqCtx.cfg.geminiApiKey),
      emailConfigured: Boolean(reqCtx.cfg.emailApiKey),
      localMail: Boolean(reqCtx.cfg.localMail),
      freeLaunchMode: flags.freeLaunchMode,
      aiEnabled: flags.aiEnabled,
      announcementBanner: flags.announcementBanner
    }
  };
}

async function handleRegister(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  await enforceRateLimit(reqCtx.db, { scope: 'signup', identifier: reqCtx.ip, max: 10, windowSeconds: 3600 });

  const input = registerSchema.parse(parseJsonBody(reqCtx));
  await enforceRateLimit(reqCtx.db,{scope:'signup-email',identifier:input.email,max:5,windowSeconds:3600});
  if (input.email === reqCtx.cfg.adminEmail && !timingSafeEqualStr(input.setupToken,reqCtx.cfg.adminSetupToken)) {
    throw new AppError(403,'RESERVED_ACCOUNT','Registration requires a valid administrator setup token.');
  }
  const existing = await reqCtx.db.query('SELECT id FROM users WHERE email = $1', [input.email]);
  if (existing.rows.length > 0) {
    throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists. Please sign in.');
  }

  const flags = await getSystemFlags(reqCtx.db);
  const isFoundingUser = Boolean(flags.freeLaunchMode);
  const initialPlan = isFoundingUser ? 'FREE_LAUNCH' : 'FREE';
  const passwordHash = await hashPassword(input.password);
  const rawToken = generateRandomToken(24);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const userId = crypto.randomUUID();
  const shopId = crypto.randomUUID();

  const seller = {id:userId, shop_id:shopId, email:input.email, role:'USER'};
  const instant = localSeller(reqCtx.cfg,seller);
  const cookies = await reqCtx.db.withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO users (id, name, email, password_hash, email_verified, role, status, plan_code, is_founding_user)
       VALUES ($1, $2, $3, $4, FALSE, 'USER', 'ACTIVE', $5, $6)`,
      [userId, input.name, input.email, passwordHash, initialPlan, isFoundingUser]
    );
    await tx.query(
      `INSERT INTO shops (id, user_id, shop_name, upi_id)
       VALUES ($1, $2, $3, $4)`,
      [shopId, userId, input.shopName, input.upiId || null]
    );
    if (instant) return sessions.issue({...reqCtx,db:tx},seller,false);
    await tx.query(
      `INSERT INTO email_tokens (id, user_id, token_type, token_hash, expires_at)
       VALUES ($1, $2, 'VERIFY_EMAIL', $3, $4)`,
      [crypto.randomUUID(), userId, tokenHash, expiresAt]
    );
  });

  if (instant) {
    return {statusCode:201,cookies,body:{ok:true,signedIn:true,requiresVerification:false,emailSent:false}};
  }

  let emailSent = false;
  let emailNote = "We couldn't send the email. Try again in a minute.";
  try {
    await getEmailClient(reqCtx).sendVerificationEmail({
      to: input.email,
      toName: input.name,
      token: rawToken,
      cfg: reqCtx.cfg
    });
    emailSent = true;
    emailNote = 'Verification email sent. Check your inbox to verify your account before signing in.';
  } catch {
    // The account and its expiring verification token are already committed. Let the
    // user retry through the existing resend flow without claiming delivery succeeded.
  }

  return {
    statusCode: 201,
    body: {
      ok: true,
      emailSent,
      requiresVerification: true,
      message: mailMessage(reqCtx, emailNote)
    }
  };
}

async function handleVerifyEmail(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const input = verifyEmailSchema.parse(parseJsonBody(reqCtx));
  const tokenHash = hashToken(input.token);

  const res = await reqCtx.db.query(
    `SELECT id, user_id, expires_at, used_at
     FROM email_tokens
     WHERE token_type = 'VERIFY_EMAIL' AND token_hash = $1`,
    [tokenHash]
  );

  const row = res.rows[0];
  if (!row || row.used_at || new Date(row.expires_at) < new Date()) {
    throw new AppError(400, 'INVALID_OR_EXPIRED_TOKEN', 'Verification link is invalid or has expired.');
  }

  await reqCtx.db.withTransaction(async (tx) => {
    await tx.query('UPDATE users SET email_verified = TRUE, updated_at = NOW() WHERE id = $1', [row.user_id]);
    await consume(tx,row.id);
  });

  return {
    body: { ok: true, message: 'Email verified! You can now log in.' }
  };
}

async function handleResendVerification(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const input = emailOnlySchema.parse(parseJsonBody(reqCtx));
  await enforceRateLimit(reqCtx.db,{scope:'reset-ip',identifier:reqCtx.ip,max:20,windowSeconds:900});
  await enforceRateLimit(reqCtx.db,{scope:'reset-email',identifier:input.email,max:5,windowSeconds:900});

  const userRes = await reqCtx.db.query('SELECT id, name, email, email_verified FROM users WHERE email = $1', [input.email]);
  const user = userRes.rows[0];
  if (!user || user.email_verified) {
    return { body: { ok: true, message: 'If that account is unverified, a verification email has been sent.' } };
  }

  const rawToken = generateRandomToken(24);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  await reqCtx.db.query(
    `INSERT INTO email_tokens (id, user_id, token_type, token_hash, expires_at)
     VALUES ($1, $2, 'VERIFY_EMAIL', $3, $4)`,
    [crypto.randomUUID(), user.id, tokenHash, expiresAt]
  );

  await getEmailClient(reqCtx).sendVerificationEmail({
    to: user.email,
    toName: user.name,
    token: rawToken,
    cfg: reqCtx.cfg
  });

  return { body: { ok: true, message: mailMessage(reqCtx, 'Verification email sent. Check your inbox.') } };
}

async function handleLogin(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const input = loginSchema.parse(parseJsonBody(reqCtx));
  await enforceRateLimit(reqCtx.db,{scope:'login-ip',identifier:reqCtx.ip,max:40,windowSeconds:900});
  await enforceRateLimit(reqCtx.db,{scope:'login-email',identifier:input.email,max:10,windowSeconds:900});

  const res = await reqCtx.db.query(
    `SELECT u.id, u.name, u.email, u.password_hash, u.email_verified, u.role, u.status, u.plan_code, u.is_founding_user, u.two_factor_enabled,
            s.id AS shop_id, s.shop_name, s.upi_id
     FROM users u
     JOIN shops s ON s.user_id = u.id
     WHERE u.email = $1`,
    [input.email]
  );

  const user = res.rows[0];
  if (!user || !(await verifyPassword(input.password, user.password_hash))) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }
  return finishLogin(reqCtx,user,input);
}

async function handleGoogle(ctx) {
  const { z } = require('zod');
  if (ctx.method !== 'POST') throw new AppError(405,'METHOD_NOT_ALLOWED','Use POST.');
  if (!ctx.cfg.googleClientId) throw new AppError(503,'PROVIDER_DISABLED','Please sign in with email.');
  if (!(ctx.headers.origin || ctx.headers.Origin) || !/^application\/json(?:;|$)/i.test(ctx.headers['content-type'] || ctx.headers['Content-Type'] || '')) {
    throw new AppError(403,'INVALID_REQUEST','Please sign in from ShopDM.');
  }
  await enforceRateLimit(ctx.db,{scope:'login-ip',identifier:ctx.ip,max:40,windowSeconds:900});
  const body = parseJsonBody(ctx);
  const identity = await verifyGoogle(body?.credential,ctx.cfg.googleClientId);
  const input = z.object({
    rememberMe:z.boolean().default(true), terms:z.boolean().default(false),
    shopName:registerSchema.shape.shopName.optional(),
    linkPassword:z.string().max(256).optional(), linkEmail:registerSchema.shape.email.optional()
  }).parse(body);
  return signInWithIdentity(ctx,identity,input);
}

async function signInWithIdentity(ctx,identity,input) {
  const {email,sub,name,authoritative} = identity;
  const lookup = async (byId) => (await ctx.db.query(
    `SELECT u.id,u.name,u.email,u.google_sub,u.email_verified,u.password_hash,u.role,u.status,u.is_founding_user,
      u.two_factor_enabled,s.id AS shop_id,s.shop_name,s.upi_id
     FROM users u JOIN shops s ON s.user_id=u.id WHERE ${byId ? 'u.google_sub' : 'u.email'}=$1`,
    [byId ? sub : email])).rows[0];
  let user = await lookup(true) || await lookup(false);
  await enforceRateLimit(ctx.db,{scope:'login-email',identifier:user?.email || email,max:10,windowSeconds:900});
  if (!user) {
    if (email === ctx.cfg.adminEmail) throw new AppError(403,'RESERVED_ACCOUNT','Use administrator registration.');
    if (!input.terms) throw new AppError(400,'PROVIDER_SIGNUP','Choose Sign up, agree to the terms and continue with Google.');
    await enforceRateLimit(ctx.db,{scope:'signup',identifier:ctx.ip,max:10,windowSeconds:3600});
    await enforceRateLimit(ctx.db,{scope:'signup-email',identifier:email,max:5,windowSeconds:3600});
    const id = crypto.randomUUID();
    const founding = Boolean((await getSystemFlags(ctx.db)).freeLaunchMode);
    const hash = await hashPassword(generateRandomToken(32));
    await ctx.db.withTransaction(async tx => {
      await tx.query(`INSERT INTO users (id,name,email,password_hash,email_verified,role,status,plan_code,is_founding_user,google_sub)
        VALUES ($1,$2,$3,$4,TRUE,'USER','ACTIVE',$5,$6,$7)`,
        [id,name,email,hash,founding?'FREE_LAUNCH':'FREE',founding,sub]);
      await tx.query('INSERT INTO shops (id,user_id,shop_name) VALUES ($1,$2,$3)',
        [crypto.randomUUID(),id,input.shopName || 'My Shop']);
    });
    user = await lookup(true);
  }
  if (!user || (user.google_sub && user.google_sub!==sub)) throw invalidGoogle();
  if (user.status==='SUSPENDED') throw new AppError(403,'ACCOUNT_SUSPENDED','This account is locked.');
  if ((user.role==='ADMIN' || user.email===ctx.cfg.adminEmail) && email!==ctx.cfg.adminEmail) throw invalidGoogle();
  if (!user.email_verified && !localSeller(ctx.cfg,user)) {
    throw new AppError(403,'EMAIL_LOGIN','Verify your ShopDM email before connecting Google.');
  }
  if (!user.google_sub) {
    // A third-party address can change ownership after Google first verifies it.
    if (!user.email_verified || !authoritative) {
      if (!input.linkPassword || input.linkEmail!==email) throw new AppError(409,'LINK_PROVIDER','Enter your existing ShopDM password, then choose Google again to connect this account.',{email});
      if (!(await verifyPassword(input.linkPassword,user.password_hash))) throw invalidGoogle();
    }
    const linked = await ctx.db.query("UPDATE users SET google_sub=$1,email_verified=TRUE WHERE id=$2 AND google_sub IS NULL AND password_hash=$3 AND status='ACTIVE' RETURNING id",[sub,user.id,user.password_hash]);
    if (!linked.rows.length) throw new AppError(409,'RETRY_LOGIN','Please try signing in again.');
    user.email_verified=true;
  }
  return finishLogin(ctx,user,input);
}

async function finishLogin(reqCtx,user,input) {
  if (user.status === 'SUSPENDED') {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your account has been suspended by an administrator.');
  }
  if (!user.email_verified && !localSeller(reqCtx.cfg,user)) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email first.');
  }

  if (user.role === 'ADMIN' && user.email !== reqCtx.cfg.adminEmail) throw new AppError(403,'ADMIN_DISABLED','Admin access disabled.');
  if (user.two_factor_enabled || user.role === 'ADMIN' || user.email === reqCtx.cfg.adminEmail) {
    const code = generateNumericCode(6);
    const challengeId = crypto.randomUUID();
    const codeHash = crypto.createHmac('sha256',reqCtx.cfg.jwtSecret).update(challengeId+code).digest('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await reqCtx.db.query(
      `INSERT INTO email_tokens (id, user_id, token_type, token_hash, expires_at)
       VALUES ($1, $2, 'ADMIN_2FA', $3, $4)`,
      [challengeId, user.id, codeHash, expiresAt]
    );
    await getEmailClient(reqCtx).sendAdminTwoFactorCode({
      to: user.email,
      toName: user.name,
      code,
      cfg: reqCtx.cfg
    });
    const challengeToken = signTwoFactorChallenge(user.id, reqCtx.cfg, challengeId);
    return {
      body: {
        requiresTwoFactor: true,
        challengeToken,
        message: mailMessage(reqCtx,'A 6-digit verification code was sent to your email.')
      }
    };
  }

  const cookies = await completeLogin(reqCtx,user,false,input.rememberMe);
  const entitlements = await getUserEntitlements(reqCtx.db, user.id, user.shop_id);

  return {
    cookies,
    body: {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isFoundingUser: Boolean(user.is_founding_user),
        twoFactorEnabled: Boolean(user.two_factor_enabled)
      },
      shop: {
        id: user.shop_id,
        shopName: user.shop_name,
        upiId: user.upi_id || ''
      },
      entitlements
    }
  };
}

async function handleTwoFactorVerify(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  await enforceRateLimit(reqCtx.db, { scope: 'login', identifier: `${reqCtx.ip}:2fa`, max: 10, windowSeconds: 900 });

  const input = twoFactorVerifySchema.parse(parseJsonBody(reqCtx));
  let challenge;
  try { challenge = verifyTwoFactorChallenge(input.challengeToken, reqCtx.cfg); }
  catch { throw new AppError(401,'INVALID_CHALLENGE','Sign in again.'); }

  const tokenRes = await reqCtx.db.query(
    `SELECT id, token_hash, attempts, expires_at, used_at
     FROM email_tokens
     WHERE user_id = $1 AND id = $2 AND token_type = 'ADMIN_2FA' AND used_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [challenge.userId, challenge.challengeId]
  );

  const tokenRow = tokenRes.rows[0];
  if (!tokenRow || new Date(tokenRow.expires_at) < new Date() || Number(tokenRow.attempts) >= 5) {
    throw new AppError(401, 'INVALID_2FA_CODE', 'Verification code expired or too many failed attempts.');
  }

  if (!timingSafeEqualStr(crypto.createHmac('sha256',reqCtx.cfg.jwtSecret).update(tokenRow.id+input.code).digest('hex'),tokenRow.token_hash)) {
    await reqCtx.db.query('UPDATE email_tokens SET attempts = attempts + 1 WHERE id = $1', [tokenRow.id]);
    throw new AppError(401, 'INVALID_2FA_CODE', 'Incorrect 6-digit verification code.');
  }

  await consume(reqCtx.db,tokenRow.id);

  const userRes = await reqCtx.db.query(
    `SELECT u.id, u.name, u.email, u.email_verified, u.role, u.status, u.is_founding_user, u.two_factor_enabled,
            s.id AS shop_id, s.shop_name, s.upi_id
     FROM users u JOIN shops s ON s.user_id = u.id
     WHERE u.id = $1`,
    [challenge.userId]
  );
  const user = userRes.rows[0];
  if (!user || (!user.email_verified && !localSeller(reqCtx.cfg,user)) || user.status === 'SUSPENDED' || (user.role === 'ADMIN' && user.email !== reqCtx.cfg.adminEmail)) {
    throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Account unavailable.');
  }

  const cookies = await completeLogin(reqCtx,user,true,input.rememberMe);
  const entitlements = await getUserEntitlements(reqCtx.db, user.id, user.shop_id);

  return {
    cookies,
    body: {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isFoundingUser: Boolean(user.is_founding_user),
        twoFactorEnabled: Boolean(user.two_factor_enabled)
      },
      shop: {
        id: user.shop_id,
        shopName: user.shop_name,
        upiId: user.upi_id || ''
      },
      entitlements
    }
  };
}

async function handleTwoFactorToggle(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const input = twoFactorToggleSchema.parse(parseJsonBody(reqCtx));
  if (!input.enabled && (auth.role === 'ADMIN' || auth.email === reqCtx.cfg.adminEmail)) throw new AppError(403,'MFA_REQUIRED','Admin verification is mandatory.');
  if (input.enabled && !reqCtx.cfg.emailApiKey && !reqCtx.deps?.emailService) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Configure EMAIL_API_KEY (Brevo) before enabling email 2FA.');
  }

  await reqCtx.db.withTransaction(async tx => {
    await tx.query('UPDATE users SET two_factor_enabled = $1, updated_at = NOW() WHERE id = $2', [input.enabled, auth.userId]);
    if (input.enabled && !auth.mfa) await tx.query('DELETE FROM auth_sessions WHERE user_id=$1',[auth.userId]);
  });
  if (auth.role === 'ADMIN') {
    await logAdminAction(reqCtx.db, {
      adminUserId: auth.userId,
      action: input.enabled ? 'ENABLE_2FA' : 'DISABLE_2FA',
      targetType: 'user',
      targetId: auth.userId
    });
  }

  return { body: { ok: true, twoFactorEnabled: input.enabled, signInAgain: input.enabled && !auth.mfa } };
}

async function handleForgotPassword(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const input = emailOnlySchema.parse(parseJsonBody(reqCtx));
  await enforceRateLimit(reqCtx.db,{scope:'reset-ip',identifier:reqCtx.ip,max:20,windowSeconds:900});
  await enforceRateLimit(reqCtx.db,{scope:'reset-email',identifier:input.email,max:5,windowSeconds:900});

  const userRes = await reqCtx.db.query('SELECT id, name, email FROM users WHERE email = $1', [input.email]);
  const user = userRes.rows[0];

  if (!user) {
    return { body: { ok: true, message: mailMessage(reqCtx,'If an account exists for that email, a 6-digit password reset code has been sent.') } };
  }

  if (!reqCtx.cfg.jwtSecret || reqCtx.cfg.jwtSecret.length < 32) {
    throw new AppError(503, 'AUTH_NOT_CONFIGURED', 'Password reset is temporarily unavailable.');
  }
  const code = generateNumericCode(6);
  const tokenId = crypto.randomUUID();
  const tokenHash = crypto.createHmac('sha256', reqCtx.cfg.jwtSecret).update(`${tokenId}:${code}`).digest('hex');
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

  await reqCtx.db.query(
    `INSERT INTO email_tokens (id, user_id, token_type, token_hash, expires_at)
     VALUES ($1, $2, 'RESET_PASSWORD', $3, $4)`,
    [tokenId, user.id, tokenHash, expiresAt]
  );

  try {
    await getEmailClient(reqCtx).sendPasswordResetEmail({
      to: user.email,
      toName: user.name,
      code,
      cfg: reqCtx.cfg
    });
  } catch (error) {
    await reqCtx.db.query(
      `UPDATE email_tokens SET used_at = NOW() WHERE id = $1 AND used_at IS NULL`,
      [tokenId]
    ).catch(() => {});
    throw error;
  }
  await reqCtx.db.query(
    `UPDATE email_tokens SET used_at = NOW()
     WHERE user_id = $1 AND token_type = 'RESET_PASSWORD' AND id <> $2 AND used_at IS NULL`,
    [user.id, tokenId]
  );

  return { body: { ok: true, message: mailMessage(reqCtx,'If an account exists for that email, a 6-digit password reset code has been sent.') } };
}

async function handleResetPassword(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  await enforceRateLimit(reqCtx.db, { scope: 'reset', identifier: `${reqCtx.ip}:confirm`, max: 10, windowSeconds: 900 });

  const input = resetPasswordSchema.parse(parseJsonBody(reqCtx));
  if (input.email) {
    await enforceRateLimit(reqCtx.db, { scope: 'reset-confirm-email', identifier: input.email, max: 10, windowSeconds: 900 });
  }
  let row;
  if (input.code) {
    const userRes = await reqCtx.db.query('SELECT id FROM users WHERE email = $1', [input.email]);
    const user = userRes.rows[0];
    if (user) {
      const res = await reqCtx.db.query(
        `SELECT id, user_id, token_hash, expires_at, used_at, attempts
         FROM email_tokens
         WHERE token_type = 'RESET_PASSWORD' AND user_id = $1
         ORDER BY created_at DESC LIMIT 1`,
        [user.id]
      );
      row = res.rows[0];
    }
    if (!row || row.used_at || new Date(row.expires_at) < new Date() || Number(row.attempts) >= 5) {
      throw new AppError(400, 'INVALID_OR_EXPIRED_TOKEN', 'The reset code is invalid or has expired.');
    }
    if (!reqCtx.cfg.jwtSecret || reqCtx.cfg.jwtSecret.length < 32) {
      throw new AppError(503, 'AUTH_NOT_CONFIGURED', 'Password reset is temporarily unavailable.');
    }
    const submittedHash = crypto.createHmac('sha256', reqCtx.cfg.jwtSecret).update(`${row.id}:${input.code}`).digest('hex');
    if (!timingSafeEqualStr(submittedHash, row.token_hash)) {
      await reqCtx.db.query(
        `UPDATE email_tokens SET attempts = attempts + 1
         WHERE id = $1 AND used_at IS NULL AND expires_at > NOW() AND attempts < 5`,
        [row.id]
      );
      throw new AppError(400, 'INVALID_OR_EXPIRED_TOKEN', 'The reset code is incorrect or has expired.');
    }
  } else {
    const tokenHash = hashToken(input.token);
    const res = await reqCtx.db.query(
      `SELECT id, user_id, expires_at, used_at, attempts
       FROM email_tokens
       WHERE token_type = 'RESET_PASSWORD' AND token_hash = $1`,
      [tokenHash]
    );
    row = res.rows[0];
  }

  if (!row || row.used_at || new Date(row.expires_at) < new Date()) {
    throw new AppError(400, 'INVALID_OR_EXPIRED_TOKEN', 'The reset code or token is invalid or has expired.');
  }

  const nextHash = await hashPassword(input.newPassword);
  await reqCtx.db.withTransaction(async (tx) => {
    await consume(tx,row.id);
    await tx.query('DELETE FROM auth_sessions WHERE user_id=$1',[row.user_id]);
    await tx.query('UPDATE email_tokens SET used_at=NOW() WHERE user_id=$1 AND id<>$2 AND used_at IS NULL',[row.user_id,row.id]);
    await tx.query('UPDATE users SET password_hash = $1, email_verified = TRUE, updated_at = NOW() WHERE id = $2', [nextHash, row.user_id]);
  });

  return { body: { ok: true, message: 'Password updated! You can now sign in with your new password.' } };
}

const handleLogout = sessions.logout;

async function handleMe(reqCtx) {
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;
  const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);

  return {
    body: {
      user: {
        id: auth.userId,
        name: auth.name,
        email: auth.email,
        role: auth.role,
        isFoundingUser: auth.isFoundingUser,
        twoFactorEnabled: auth.twoFactorEnabled
      },
      shop: {
        id: auth.shopId,
        shopName: auth.shopName,
        upiId: auth.upiId
      },
      entitlements
    }
  };
}

async function handleDeleteAccount(reqCtx) {
  if (reqCtx.method !== 'DELETE' && reqCtx.method !== 'POST') {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use DELETE.');
  }
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  const input = deleteAccountSchema.parse(parseJsonBody(reqCtx));
  const res = await reqCtx.db.query('SELECT password_hash FROM users WHERE id = $1', [auth.userId]);
  const user = res.rows[0];
  if (!user || !(await verifyPassword(input.password, user.password_hash))) {
    throw new AppError(401, 'INVALID_PASSWORD', 'Incorrect password. Account deletion cancelled.');
  }

  await reqCtx.db.query('DELETE FROM users WHERE id = $1', [auth.userId]);

  return {
    cookies: sessions.clearCookies(reqCtx),
    body: { ok: true, deletedUserId: auth.userId }
  };
}

module.exports = {
  handleGoogle,
  handleHealth,
  handleRegister,
  handleVerifyEmail,
  handleResendVerification,
  handleLogin,
  handleTwoFactorVerify,
  handleTwoFactorToggle,
  handleForgotPassword,
  handleResetPassword,
  handleLogout,
  handleMe,
  handleDeleteAccount
};
