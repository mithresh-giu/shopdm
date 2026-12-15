const crypto = require('crypto');
const { AppError } = require('../errors');
const { authenticateRequest } = require('../auth');
const { enforceRateLimit } = require('../rateLimit');
const { assertCanRunAi, getUserEntitlements, withShopLock } = require('../plans');
const { createAiExtractor } = require('../ai');
const { parseMultipartImages } = require('../multipart');
const { parseJsonBody } = require('../http');
const { extractTextSchema } = require('../validation');

function getExtractor(reqCtx) {
  return reqCtx.deps?.aiExtractor || createAiExtractor();
}

async function reserveJob(ctx, auth, source) {
  if (!ctx.cfg.geminiApiKey && !ctx.deps?.aiExtractor) {
    throw new AppError(503,'AI_NOT_CONFIGURED','Use local chat reading or fill in the order manually.');
  }
  return withShopLock(ctx.db,auth.shopId,async tx => {
    await tx.query(
      "UPDATE extraction_jobs SET extraction_status='FAILED' WHERE shop_id=$1 AND extraction_status='PENDING' AND created_at<$2",
      [auth.shopId,new Date(Date.now()-120000)]
    );
    await assertCanRunAi(tx,auth.userId,auth.shopId);
    const pending = await tx.query(
      "SELECT id FROM extraction_jobs WHERE shop_id=$1 AND extraction_status='PENDING' LIMIT 1",
      [auth.shopId]
    );
    if (pending.rows.length) throw new AppError(429,'AI_BUSY','A message is already being read. Try again shortly.');
    const id = crypto.randomUUID();
    await tx.query(
      "INSERT INTO extraction_jobs (id, shop_id, source_type, extraction_status) VALUES ($1,$2,$3,'PENDING')",
      [id,auth.shopId,source]
    );
    return id;
  });
}

async function handleExtractText(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  await enforceRateLimit(reqCtx.db, { scope: 'ai', identifier: auth.shopId, max: 20, windowSeconds: 60 });
  const input = extractTextSchema.parse(parseJsonBody(reqCtx));
  const jobId = await reserveJob(reqCtx,auth,'TEXT');

  try {
    const extraction = await getExtractor(reqCtx).extractFromText({
      text: input.text,
      channel: input.channel,
      cfg: reqCtx.cfg
    });

    await reqCtx.db.query(
      `UPDATE extraction_jobs
       SET extraction_status = 'COMPLETED', extracted_data = NULL, confidence_data = NULL
       WHERE id = $1`,
      [jobId]
    );

    const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
    return { body: { jobId, status: 'COMPLETED', extraction, entitlements } };
  } catch (err) {
    await reqCtx.db.query(
      `UPDATE extraction_jobs SET extraction_status = 'FAILED', error_message = $1 WHERE id = $2`,
      ['Extraction failed', jobId]
    ).catch(() => {});
    throw err;
  }
}

async function handleExtractImage(reqCtx) {
  if (reqCtx.method !== 'POST') throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
  reqCtx.userId = auth.userId;

  await enforceRateLimit(reqCtx.db, { scope: 'ai', identifier: auth.shopId, max: 20, windowSeconds: 60 });

  let parsed = null;
  let jobId = null;

  try {
    parsed = await parseMultipartImages(reqCtx, {
      maxUploadMb: reqCtx.cfg.maxUploadMb,
      maxUploadFiles: reqCtx.cfg.maxUploadFiles
    });

    const channel = ['whatsapp', 'instagram', 'auto'].includes(parsed.fields?.channel)
      ? parsed.fields.channel
      : 'auto';

    jobId = await reserveJob(reqCtx,auth,'IMAGE');

    const extraction = await getExtractor(reqCtx).extractFromImages({
      images: parsed.files,
      channel,
      cfg: reqCtx.cfg
    });

    await reqCtx.db.query(
      `UPDATE extraction_jobs
       SET extraction_status = 'COMPLETED', extracted_data = NULL, confidence_data = NULL
       WHERE id = $1`,
      [jobId]
    );

    const entitlements = await getUserEntitlements(reqCtx.db, auth.userId, auth.shopId);
    return {
      body: {
        jobId,
        status: 'COMPLETED',
        imageCount: parsed.files.length,
        extraction,
        entitlements
      }
    };
  } catch (err) {
    if (jobId) {
      await reqCtx.db.query(
        `UPDATE extraction_jobs SET extraction_status = 'FAILED', error_message = $1 WHERE id = $2`,
        ['Extraction failed', jobId]
      ).catch(() => {});
    }
    throw err;
  } finally {
    reqCtx.body = '';
    if (Buffer.isBuffer(reqCtx.rawBody)) reqCtx.rawBody.fill(0);
    reqCtx.rawBody = null;
    // Images live only in memory and are cleared immediately after extraction
    if (parsed && Array.isArray(parsed.files)) {
      for (const f of parsed.files) {
        f.base64 = '';
      }
      parsed.files.length = 0;
    }
  }
}

module.exports = { handleExtractText, handleExtractImage };
