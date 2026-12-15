const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { PGlite } = require('@electric-sql/pglite');
const lockfile = require('proper-lockfile');
const { getConfig } = require('../lib/config');
const { applyFiles } = require('../db/migrate');
const { createEmailService } = require('../lib/email');

const defaultDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'ShopDM');

function localSecret(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag:'wx', mode:0o600 });
  }
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Invalid local key file ' + file);
  return value;
}

// Keep previews outside the web root. The browser cannot fetch another user's mail.
function createMailbox(dir) {
  const file = path.join(dir, 'inbox.html');
  const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const messages = [];
  function render() {
    const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>ShopDM local inbox</title><style>body{font:16px/1.5 system-ui;background:#f4efe4;color:#171412;max-width:680px;margin:3em auto;padding:0 16px}article{background:#fffaf2;border:2px solid;padding:20px;margin:20px 0;box-shadow:4px 4px}a{color:#2438e8}code{overflow-wrap:anywhere}h1{letter-spacing:-1px}</style>' +
      '<h1>ShopDM · Local inbox</h1>Refresh this file for new messages. Keep it private. No email leaves this computer.' +
      messages.join('');
    fs.writeFileSync(file, html, { mode:0o600 });
  }
  render();
  return createEmailService({
    async sendMail({to, subject, htmlContent}) {
      // Only the app's templates, fixed loopback origin and server-generated tokens go in HTML.
      messages.unshift('<article><strong>' + escape(subject) + '</strong><br>' + escape(to) + ' · ' +
        new Date().toLocaleString() + htmlContent + '</article>');
      messages.length = Math.min(messages.length, 20);
      render();
      return {sent:true};
    }
  });
}

async function openLocal(cfg, dir = defaultDir) {
  if (cfg.isProduction || cfg.databaseUrl || !/^http:\/\/127\.0\.0\.1:\d+$/.test(cfg.appUrl)) {
    throw Error('Embedded storage is only available for local development.');
  }
  fs.mkdirSync(dir, { recursive:true, mode:0o700 });
  const release = await lockfile.lock(dir, {stale:15000, update:5000}).catch(error => {
    if (error.code === 'ELOCKED') throw Error('ShopDM data is already open. Stop the other server or wait 15 seconds after a crash.');
    throw error;
  });
  let pg;
  async function close() {
    try { await pg?.close(); } finally { await release(); }
  }
  try {
    const config = {
      ...cfg,
      jwtSecret: cfg.jwtSecret || localSecret(dir, 'session.key'),
      encryptionKey: localSecret(dir, 'customer.key'),
      adminEmail: cfg.adminEmail || 'admin@shopdm.test',
      adminSetupToken: cfg.adminSetupToken || localSecret(dir,'admin-token.txt'),
      backupKey: localSecret(dir,'backup.key'),
      localMail: !cfg.emailApiKey
    };
    pg = new PGlite(path.join(dir, 'postgres'));
    await pg.waitReady;
    await applyFiles(pg);
    await pg.transaction(tx => require('../lib/customerData').backfill(tx,config));
    await pg.exec(`
      DELETE FROM auth_sessions WHERE expires_at < NOW();
      DELETE FROM email_tokens WHERE expires_at < NOW();
      DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '1 day';
      DELETE FROM error_logs WHERE created_at < NOW() - INTERVAL '30 days';
    `);
    const db = {
      query: (sql, params = []) => pg.query(sql, params),
      withTransaction: fn => pg.transaction(fn)
    };
    return {
      db, getConfig: () => config, close,
      emailService: config.localMail ? createMailbox(dir) : undefined
    };
  } catch (err) {
    await close();
    throw err;
  }
}

async function start(createServer) {
  const port = Number(process.env.PORT || 8888);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid PORT');
  const appUrl = 'http://127.0.0.1:' + port;
  const cfg = getConfig({appUrl});
  if (cfg.isProduction) throw Error('Use Netlify Functions for hosted environments.');
  if (cfg.databaseUrl && (!cfg.emailApiKey || cfg.jwtSecret.length < 32)) {
    throw Error('External PostgreSQL needs EMAIL_API_KEY and JWT_SECRET (at least 32 characters).');
  }
  const deps = cfg.databaseUrl ? {getConfig: () => cfg} : await openLocal(cfg);
  try {
    require('../lib/customerData').keyFor(deps.getConfig());
    const server = createServer(deps);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    console.log('ShopDM running at ' + appUrl);
    if (deps.getConfig().localMail) console.log('Local mail only. Open ' + path.join(defaultDir,'inbox.html'));
    let backupTimer;
    if (deps.getConfig().localMail) {
      const createBackup = async () => {
        try {
          await require('./recovery').snapshot(
            deps.db, deps.getConfig(), path.join(defaultDir,'backups'), deps.getConfig().backupKey
          );
          console.log('Encrypted local recovery snapshot saved.');
        } catch {
          console.error('Local recovery snapshot failed. Check local disk space.');
        }
      };
      await createBackup();
      backupTimer = setInterval(createBackup, 24 * 60 * 60 * 1000);
      backupTimer.unref();
    }
    async function shutdown() {
      if (backupTimer) clearInterval(backupTimer);
      await new Promise(resolve => server.close(resolve));
      await deps.close?.();
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return server;
  } catch (err) {
    await deps.close?.();
    throw err;
  }
}

module.exports = { openLocal, start, defaultDir };
