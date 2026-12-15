const { AppError } = require('./errors');
const { hashToken } = require('./crypto');

async function enforceRateLimit(db, {scope,identifier,max,windowSeconds}) {
  const key = scope + ':' + hashToken(String(identifier).toLowerCase());
  const now = new Date();
  const cutoff = new Date(now.getTime() - windowSeconds*1000);
  await db.query('INSERT INTO rate_limits (key,count,window_start) VALUES ($1,0,$2) ON CONFLICT (key) DO NOTHING',[key,now]);
  await db.query('UPDATE rate_limits SET count=0,window_start=$2 WHERE key=$1 AND window_start<$3',[key,now,cutoff]);
  const result = await db.query('UPDATE rate_limits SET count=count+1 WHERE key=$1 AND count<$2 RETURNING count',[key,max]);
  if (!result.rows.length) {
    const state = await db.query('SELECT window_start FROM rate_limits WHERE key=$1',[key]);
    const elapsed = state.rows[0] ? Math.floor((now.getTime() - new Date(state.rows[0].window_start).getTime()) / 1000) : 0;
    throw new AppError(429,'RATE_LIMITED','Too many attempts. Please try again later.',{
      retryAfterSeconds:Math.max(1,windowSeconds-elapsed)
    });
  }
}
module.exports={enforceRateLimit};
