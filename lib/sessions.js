const { randomUUID } = require('node:crypto');
const { hashToken, generateRandomToken, parseCookies, signSessionJwt, buildSessionCookie,
  buildClearSessionCookie } = require('./crypto');
const { AppError } = require('./errors');

const lifetime = 30 * 86400;
const invalid = () => new AppError(401, 'SESSION_EXPIRED', 'Please sign in again.');
function refreshCookie(ctx, value, age, remember = true) {
  const secure = ctx.isHttps || ctx.cfg.isProduction ? '; Secure' : '';
  return 'shopdm_refresh=' + value + '; HttpOnly; SameSite=Strict; Path=/' + (remember ? '; Max-Age=' + age : '') + secure;
}
function clearCookies(ctx) {
  return [buildClearSessionCookie(ctx), refreshCookie(ctx, '', 0)];
}
function cookies(ctx, user, id, raw, expires, remember = true) {
  const jwt = signSessionJwt({userId:user.id, shopId:user.shop_id, sid:id}, ctx.cfg);
  return [buildSessionCookie(jwt, ctx, remember), refreshCookie(ctx, raw, Math.floor((expires - Date.now()) / 1000), remember)];
}
async function issue(ctx, user, mfa, remember = true) {
  const id = randomUUID();
  const raw = generateRandomToken();
  const expires = new Date(Date.now() + lifetime * 1000);
  const result = cookies(ctx, user, id, raw, expires, remember);
  await ctx.db.query('INSERT INTO auth_sessions (id,user_id,refresh_hash,mfa,expires_at,remember_me) VALUES ($1,$2,$3,$4,$5,$6)',
    [id,user.id,hashToken(raw),mfa,expires,remember]);
  return result;
}
function refreshHash(ctx) {
  const raw = parseCookies(ctx.headers.cookie || ctx.headers.Cookie).shopdm_refresh;
  return /^[a-f0-9]{64}$/.test(raw || '') ? hashToken(raw) : null;
}
async function handleRefresh(ctx) {
  if (ctx.method !== 'POST') throw new AppError(405,'METHOD_NOT_ALLOWED','Use POST.');
  const old = refreshHash(ctx);
  if (!old) throw invalid();
  const raw = generateRandomToken();
  return ctx.db.withTransaction(async tx => {
    const { rows } = await tx.query(
      'UPDATE auth_sessions SET refresh_hash=$1 WHERE refresh_hash=$2 AND expires_at>NOW() RETURNING id,user_id,mfa,expires_at,remember_me',
      [hashToken(raw),old]);
    const session = rows[0];
    if (!session) throw invalid();
    const result = await tx.query(
      "SELECT u.id,u.email,u.email_verified,u.role,u.two_factor_enabled,s.id AS shop_id FROM users u JOIN shops s ON s.user_id=u.id WHERE u.id=$1 AND u.status='ACTIVE'",
      [session.user_id]);
    const user = result.rows[0];
    if (!user || (!user.email_verified && !require('./auth').localSeller(ctx.cfg,user)) || (user.role === 'ADMIN' && user.email !== ctx.cfg.adminEmail) ||
        ((user.two_factor_enabled || user.email === ctx.cfg.adminEmail) && !session.mfa)) throw invalid();
    return {cookies:cookies(ctx,user,session.id,raw,new Date(session.expires_at),session.remember_me !== false),body:{ok:true}};
  });
}
async function logout(ctx) {
  if (ctx.method !== 'POST') throw new AppError(405,'METHOD_NOT_ALLOWED','Use POST.');
  const hash = refreshHash(ctx);
  const session = hash && (await ctx.db.query('SELECT user_id FROM auth_sessions WHERE refresh_hash=$1 AND expires_at>NOW()', [hash])).rows[0];
  let userId = session?.user_id;
  if (!userId) {
    try {
      userId = (await require('./auth').authenticateRequest(ctx.db,ctx,ctx.cfg)).userId;
    } catch (err) {
      if (err.statusCode !== 401) throw err;
    }
  }
  if (userId) await ctx.db.query('DELETE FROM auth_sessions WHERE user_id=$1',[userId]);
  return {cookies:clearCookies(ctx),body:{ok:true}};
}
module.exports = {issue, handleRefresh, logout, clearCookies};
