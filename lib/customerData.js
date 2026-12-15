const { createCipheriv, createDecipheriv, randomBytes, createHmac } = require('node:crypto');
const { AppError } = require('./errors');
const { extractPincode, formatOrderRow } = require('./validation');

function keyFor(cfg) {
  if (!/^[a-fA-F0-9]{64}$/.test(cfg.encryptionKey || '')) {
    throw new AppError(503,'ENCRYPTION_NOT_CONFIGURED','Customer data key is missing or invalid.');
  }
  return Buffer.from(cfg.encryptionKey, 'hex');
}

function phoneIndex(cfg, shopId, phone) {
  return createHmac('sha256',keyFor(cfg)).update('phone:v1:'+shopId+':'+phone).digest('hex');
}

// Bind each encrypted record to its owner and order, including across CSV imports.
function protect(cfg, shopId, id, input) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',keyFor(cfg),iv);
  cipher.setAAD(Buffer.from('customer:v1:'+shopId+':'+id));
  const payload = JSON.stringify({
    customer_name:input.name, phone:input.phone, address:input.address || null,
    pincode:input.pincode || extractPincode(input.address) || null
  });
  const bytes = Buffer.concat([cipher.update(payload,'utf8'),cipher.final()]);
  return {
    phone:phoneIndex(cfg,shopId,input.phone),
    data:'v1.'+Buffer.concat([iv,cipher.getAuthTag(),bytes]).toString('base64')
  };
}

function reveal(cfg,row) {
  if (row.private_data == null) return row;
  const key = keyFor(cfg);
  try {
    if (!row.private_data.startsWith('v1.')) throw Error();
    const bytes = Buffer.from(row.private_data.slice(3),'base64');
    const decipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
    decipher.setAAD(Buffer.from('customer:v1:'+row.shop_id+':'+row.id));
    decipher.setAuthTag(bytes.subarray(12,28));
    const json = Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]);
    return {...row,...JSON.parse(json.toString('utf8'))};
  } catch {
    throw new AppError(503,'CUSTOMER_DATA_UNAVAILABLE','Customer data could not be opened. Check the server key.');
  }
}

function orderView(cfg,row) {
  return formatOrderRow(reveal(cfg,row));
}

async function backfill(tx,cfg) {
  keyFor(cfg);
  // Reject a mismatched key before writing any new records with it.
  const sample = await tx.query('SELECT id,shop_id,private_data FROM orders WHERE private_data IS NOT NULL LIMIT 1');
  if (sample.rows.length) reveal(cfg,sample.rows[0]);
  let count = 0;
  for (;;) {
    const {rows} = await tx.query(
      'SELECT id,shop_id,customer_name,phone,address,pincode FROM orders WHERE private_data IS NULL LIMIT 200 FOR UPDATE'
    );
    if (!rows.length) return count;
    for (const row of rows) {
      const secret = protect(cfg,row.shop_id,row.id,{...row,name:row.customer_name});
      await tx.query(
        "UPDATE orders SET customer_name='',phone=$1,address=NULL,pincode=NULL,private_data=$2 WHERE id=$3 AND shop_id=$4",
        [secret.phone,secret.data,row.id,row.shop_id]
      );
      count++;
    }
  }
}
module.exports = { protect, reveal, orderView, backfill, phoneIndex, keyFor };
