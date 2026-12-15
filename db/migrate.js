const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Pool } = require('pg');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function runMigrations(pool, cfg) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(725341)');
    await applyFiles(client);
    if (cfg) await require('../lib/customerData').backfill(client,cfg);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function applyFiles(pool) {
  const migrationsDir = path.resolve(__dirname, 'migrations');
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const appliedRes = await pool.query('SELECT version FROM schema_migrations');
  const applied = new Set(appliedRes.rows.map((r) => r.version));

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    // Embedded Postgres uses the simple query protocol for multi-statement files.
    if (pool.exec) await pool.exec(sql);
    else await pool.query(sql);
    await pool.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING', [file]);
    console.log(`Applied migration: ${file}`);
  }
}

if (require.main === module) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    console.error('ERROR: MIGRATION_DATABASE_URL is not set.');
    process.exit(1);
  }
  const pool = new Pool({
    ...require('../lib/connection').connectionOptions(url, process.env.NODE_ENV === 'production'),
    connectionTimeoutMillis: 10000
  });
  runMigrations(pool, require('../lib/config').getConfig())
    .then(() => {
      console.log('All migrations complete.');
      return pool.end();
    })
    .catch((err) => {
      console.error('Migration failed. Check owner access, connectivity and schema.');
      process.exit(1);
    });
}

module.exports = { runMigrations, applyFiles };
