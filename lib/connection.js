const { AppError } = require('./errors');

function connectionOptions(value, hosted = false) {
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) throw Error();
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (hosted && local) throw Error();
    // pg parses URL options after explicit TLS settings. Allow no overrides.
    for (const key of url.searchParams.keys()) {
      if (!['sslmode', 'channel_binding', 'application_name'].includes(key)) throw Error();
    }
    const tls = hosted || !local || ['require','verify-ca','verify-full'].includes(url.searchParams.get('sslmode'));
    const enableChannelBinding = url.searchParams.get('channel_binding') === 'require';
    url.searchParams.delete('sslmode');
    url.searchParams.delete('channel_binding');
    return {
      connectionString: url.href,
      enableChannelBinding,
      ssl: tls ? { rejectUnauthorized: true } : false
    };
  } catch {
    throw new AppError(503, 'DATABASE_CONFIGURATION', 'Invalid database connection settings.');
  }
}
module.exports = { connectionOptions };
