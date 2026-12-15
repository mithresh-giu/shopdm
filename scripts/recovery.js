const fs = require('node:fs');
const path = require('node:path');
const {randomBytes, createCipheriv, createDecipheriv} = require('node:crypto');
const {gzipSync,gunzipSync} = require('node:zlib');
const {PGlite} = require('@electric-sql/pglite');
const {applyFiles} = require('../db/migrate');
const {reveal,keyFor} = require('../lib/customerData');

const tables = ['plans','feature_flags','users','shops','extraction_jobs','orders','admin_audit_logs'];
const header = Buffer.from('ShopDM-1');
function key(hex) {
  if (!/^[a-f0-9]{64}$/i.test(hex || '')) throw Error('Invalid recovery key');
  return Buffer.from(hex,'hex');
}

function decode(bytes,secret) {
  if (!bytes.subarray(0,8).equals(header)) throw Error('Unrecognized archive');
  const cipher = createDecipheriv('aes-256-gcm',key(secret),bytes.subarray(8,20));
  cipher.setAAD(header);
  cipher.setAuthTag(bytes.subarray(20,36));
  const body = Buffer.concat([cipher.update(bytes.subarray(36)),cipher.final()]);
  return JSON.parse(gunzipSync(body).toString('utf8'));
}

function files(dir) {
  return fs.readdirSync(dir).filter(f=>/^shopdm-\d{13}-[a-f0-9]{8}\.backup$/.test(f)).sort();
}

async function snapshot(db,cfg,dir,secret) {
  if (key(secret).equals(keyFor(cfg))) throw Error('Use a separate backup key');
  const data = await db.withTransaction(async tx => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const result = {created:new Date().toISOString(),encryptionKey:cfg.encryptionKey};
    for (const table of tables) result[table] = (await tx.query('SELECT * FROM '+table)).rows;
    return result;
  });
  for(const row of data.orders) reveal(cfg,row);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key(secret),iv);
  cipher.setAAD(header);
  const bytes = Buffer.concat([cipher.update(gzipSync(JSON.stringify(data))),cipher.final()]);
  const name = 'shopdm-'+Date.now()+'-'+randomBytes(4).toString('hex')+'.backup';
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file = path.join(dir,name);
  fs.writeFileSync(file+'.part',Buffer.concat([header,iv,cipher.getAuthTag(),bytes]),{flag:'wx',mode:0o600});
  decode(fs.readFileSync(file+'.part'),secret);
  fs.renameSync(file+'.part',file);
  // Only rotate archives managed by this installation using this key.
  for(const old of files(dir).slice(0,-14)) {
    const oldFile = path.join(dir,old);
    try { decode(fs.readFileSync(oldFile),secret); } catch { continue; }
    fs.unlinkSync(oldFile);
  }
  return file;
}

async function restore(file,secret,destination) {
  const data = decode(fs.readFileSync(file),secret);
  keyFor(data);
  if (destination) fs.mkdirSync(destination,{mode:0o700}); // Must be a new directory.
  const pg = new PGlite(destination ? path.join(destination,'postgres') : undefined);
  try {
    await pg.waitReady;
    await applyFiles(pg);
    await pg.transaction(async tx => {
      for (const table of ['admin_audit_logs','orders','extraction_jobs','shops','users','feature_flags','plans']) {
        await tx.query('DELETE FROM '+table);
      }
      for(const table of tables) {
        for(let i=0;i<data[table].length;i+=200) {
          await tx.query('INSERT INTO '+table+' SELECT * FROM jsonb_populate_recordset(NULL::'+table+',$1::jsonb)',
            [JSON.stringify(data[table].slice(i,i+200))]);
        }
        const count = (await tx.query('SELECT count(*) AS n FROM '+table)).rows[0].n;
        if (Number(count)!==data[table].length) throw Error('Row count mismatch');
      }
      for (const row of (await tx.query('SELECT * FROM orders')).rows) reveal(data,row);
      await tx.query("UPDATE extraction_jobs SET extraction_status='FAILED' WHERE extraction_status='PENDING'");
    });
    if(destination) fs.writeFileSync(path.join(destination,'customer.key'),data.encryptionKey,{flag:'wx',mode:0o600});
    return {created:data.created,users:data.users.length,orders:data.orders.length};
  } finally { await pg.close(); }
}

if (require.main===module) {
  (async()=>{
    const {defaultDir} = require('./local');
    const cmd = process.argv[2];
    const hosted = cmd === 'external';
    const dir = process.env.SHOPDM_BACKUP_DIR || path.join(defaultDir,'backups');
    const readKey = () => {
      if (process.env.BACKUP_KEY) return process.env.BACKUP_KEY.trim();
      if (hosted) throw Error('BACKUP_KEY is required for external backup.');
      return fs.readFileSync(path.join(defaultDir,'backup.key'),'utf8').trim();
    };
    const secret = readKey();
    if (hosted) {
      if (!/^[a-f0-9]{64}$/i.test(secret || '')) throw Error();
      const cfg=require('../lib/config').getConfig();
      const {getPool,createDb}=require('../lib/db');
      const pool=getPool(cfg);
      try {
        const file=await snapshot(createDb(pool),cfg,dir,secret);
        console.log('Encrypted backup written and verified.');
      } finally { await pool.end(); }
      return;
    }
    if (cmd === 'backup') {
      const local=await require('./local').openLocal(require('../lib/config').getConfig({appUrl:'http://127.0.0.1:8888'}));
      try {
        await snapshot(local.db,local.getConfig(),dir,secret);
        console.log('Encrypted local backup written and verified.');
      } finally { await local.close(); }
      return;
    }
    const dest = cmd === 'restore' ? process.argv[3] : undefined;
    if (cmd === 'restore' && !dest) throw Error();
    const file = dest ? process.argv[4] : cmd === 'verify' ? process.argv[3] : undefined;
    const archive = file || path.join(dir,files(dir).at(-1) || '');
    if (!fs.existsSync(archive)) throw Error();
    console.log('Recovery verified', await restore(archive,secret,dest));
  })().catch(()=>{console.error('Recovery check failed. Check the archive, key, permissions and destination.');process.exitCode=1;});
}
module.exports={snapshot,restore,files};
