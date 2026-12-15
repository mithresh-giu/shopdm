const { getConfig } = require('../lib/config');
const { getPool } = require('../lib/db');

async function main() {
  const email = String(process.argv[2] || '').trim().toLowerCase();
  const cfg = getConfig();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Error('Pass exactly one valid email address.');
  if (process.argv[3] !== '--confirm-production' || process.env.SHOPDM_ALLOW_PRODUCTION_EMAIL_VERIFY !== 'YES') {
    throw Error('This operation requires --confirm-production and SHOPDM_ALLOW_PRODUCTION_EMAIL_VERIFY=YES.');
  }
  if (!cfg.isProduction || process.env.SHOPDM_VERIFY_EMAIL?.trim().toLowerCase() !== email) {
    throw Error('Refusing to continue: production mode and an exact SHOPDM_VERIFY_EMAIL match are required.');
  }

  const pool = getPool(cfg);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id, email_verified FROM users WHERE email = $1 FOR UPDATE', [email]);
    if (!found.rows.length) throw Error('No account matched the supplied email. No account was changed.');
    if (found.rows[0].email_verified) {
      await client.query('ROLLBACK');
      console.log('The matching account is already verified. No change made.');
      return;
    }
    const changed = await client.query(
      'UPDATE users SET email_verified = TRUE, updated_at = NOW() WHERE id = $1 AND email = $2 AND email_verified = FALSE RETURNING id',
      [found.rows[0].id, email]
    );
    if (changed.rows.length !== 1) throw Error('The exact account was not changed.');
    await client.query('COMMIT');
    console.log('Marked exactly one matching account as verified. No other row was changed.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(error => {
  console.error('One-time verification did not complete: ' + String(error.message || 'unknown error'));
  process.exitCode = 1;
});
