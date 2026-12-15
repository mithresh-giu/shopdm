const { Pool } = require('pg');
const { getConfig } = require('./config');
const { AppError } = require('./errors');

let sharedPool = null;
let sharedUrl = '';

function getPool(cfg = getConfig()) {
  if (!cfg.databaseUrl) {
    throw new AppError(
      503,
      'DATABASE_NOT_CONFIGURED',
      'Database connection is not configured. Set DATABASE_URL in environment variables.'
    );
  }
  if (!sharedPool || sharedUrl !== cfg.databaseUrl) {
    sharedPool = new Pool({
      ...require('./connection').connectionOptions(cfg.databaseUrl, cfg.isProduction),
      max: 2,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000,
      allowExitOnIdle: true
    });
    sharedPool.on('error', () => console.error(JSON.stringify({event:'database_idle_error'})));
    sharedUrl = cfg.databaseUrl;
  }
  return sharedPool;
}

function createDb(poolOrGetter) {
  const resolvePool = typeof poolOrGetter === 'function' ? poolOrGetter : () => poolOrGetter;

  return {
    query: (text, params = []) => resolvePool().query(text, params),
    withTransaction: async (fn) => {
      const pool = resolvePool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          query: (text, params = []) => client.query(text, params)
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
  };
}

function isDatabaseUnavailable(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  const connectionFailure = /^08/.test(code) || [
    'EAI_AGAIN','ECONNREFUSED','ECONNRESET','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH',
    'ENOTFOUND','57P01','57P02','57P03','53300','28P01','3D000'
  ].includes(code);
  return (
    connectionFailure ||
    code === 'DATABASE_NOT_CONFIGURED' ||
    msg.includes('Connection terminated') ||
    msg.includes('connect ECONNREFUSED') ||
    msg.includes('Connection timeout')
  );
}

module.exports = { getPool, createDb, isDatabaseUnavailable };
