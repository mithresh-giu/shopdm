const { createEndpoint } = require('../../lib/http');
const { AppError } = require('../../lib/errors');
const { authenticateRequest, assertAdmin } = require('../../lib/auth');
const { timingSafeEqualStr } = require('../../lib/crypto');
const { runMaintenanceCleanup } = require('../../lib/cleanup');
const { logAdminAction } = require('../../lib/audit');

async function handleCleanup(reqCtx) {
  if (reqCtx.method !== 'POST') {
    throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
  }
  const token = reqCtx.headers['x-cleanup-token'] || reqCtx.headers['X-Cleanup-Token'] || '';
  const hasSecretToken = Boolean(reqCtx.cfg.adminSetupToken && token && timingSafeEqualStr(token, reqCtx.cfg.adminSetupToken));

  let adminUserId = null;
  if (!hasSecretToken) {
    const auth = await authenticateRequest(reqCtx.db, reqCtx, reqCtx.cfg);
    assertAdmin(auth);
    adminUserId = auth.userId;
  }

  const summary = await runMaintenanceCleanup(reqCtx.db);
  if (adminUserId) {
    await logAdminAction(reqCtx.db, {
      adminUserId,
      action: 'RUN_MAINTENANCE_CLEANUP',
      targetType: 'system',
      details: summary
    });
  }

  return { body: { ok: true, summary } };
}

exports.handler = createEndpoint(handleCleanup);
exports.handleCleanup = handleCleanup;
