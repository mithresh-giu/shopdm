const { OAuth2Client } = require('google-auth-library');
const { registerSchema } = require('./validation');
const { AppError } = require('./errors');
const client = new OAuth2Client();
const invalidGoogle = () => new AppError(401,'INVALID_GOOGLE','Google sign-in failed. Please try again.');

async function verifyGoogle(credential,audience) {
  if (typeof credential !== 'string' || !credential || credential.length > 8192) throw invalidGoogle();
  try {
    const ticket = await client.verifyIdToken({idToken:credential,audience});
    const claims = ticket.getPayload();
    // The library allows clock skew. Require an unexpired token at session creation.
    if (!['accounts.google.com','https://accounts.google.com'].includes(claims.iss) ||
        claims.aud !== audience || !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now()/1000 ||
        claims.email_verified !== true || typeof claims.sub !== 'string' || !claims.sub.trim() ||
        claims.sub.length > 255) throw invalidGoogle();
    const email = registerSchema.shape.email.parse(claims.email);
    const name = registerSchema.shape.name.safeParse(claims.name);
    return {email,sub:claims.sub,name:name.success ? name.data : 'Shop owner',
      authoritative:email.endsWith('@gmail.com') || Boolean(claims.hd)};
  } catch {
    throw invalidGoogle();
  }
}
module.exports = {verifyGoogle,invalidGoogle};
