async function runMaintenanceCleanup(db) {
  const [sessionsRes, tokensRes, limitsRes, errorsRes, staleJobsRes] = await Promise.all([
    db.query('DELETE FROM auth_sessions WHERE expires_at < NOW()'),
    db.query('DELETE FROM email_tokens WHERE expires_at < NOW()'),
    db.query("DELETE FROM rate_limits WHERE window_start < NOW() - INTERVAL '1 day'"),
    db.query("DELETE FROM error_logs WHERE created_at < NOW() - INTERVAL '30 days'"),
    db.query(
      `UPDATE extraction_jobs
       SET extraction_status = 'FAILED', error_message = 'Expired'
       WHERE extraction_status = 'PENDING' AND created_at < NOW() - INTERVAL '10 minutes'`
    )
  ]);

  return {
    deletedSessions: Number(sessionsRes.rowCount || 0),
    deletedTokens: Number(tokensRes.rowCount || 0),
    deletedRateLimits: Number(limitsRes.rowCount || 0),
    deletedErrorLogs: Number(errorsRes.rowCount || 0),
    expiredJobs: Number(staleJobsRes.rowCount || 0)
  };
}

module.exports = { runMaintenanceCleanup };
