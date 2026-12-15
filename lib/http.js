const { ZodError } = require('zod');
const { getConfig } = require('./config');
const { getPool, createDb, isDatabaseUnavailable } = require('./db');
const { AppError } = require('./errors');
const { logServerError, reportToSentry } = require('./audit');

function normalizeHeaders(input = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(input || {})) {
    headers[String(name).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value ?? '');
  }
  return headers;
}

function parseHttpOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function originCheck(headers, cfg) {
  const production = Boolean(cfg.isProduction);
  const originValue = headers.origin || '';
  const originUrl = parseHttpOrigin(originValue);
  const expectedUrl = parseHttpOrigin(cfg.appUrl || '');
  const localDevelopmentOrigin = !production && originUrl &&
    ['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname);
  let reason = null;

  if (!originValue && production) reason = 'missing_origin';
  else if (originValue && !originUrl) reason = 'malformed_origin';
  else if (!expectedUrl) reason = 'invalid_trusted_origin_configuration';
  else if (production && expectedUrl.protocol !== 'https:') reason = 'trusted_origin_must_use_https';
  else if (production && originUrl?.protocol !== 'https:') reason = 'origin_must_use_https';
  else if (originUrl && expectedUrl && originUrl.origin !== expectedUrl.origin && !localDevelopmentOrigin) reason = 'origin_mismatch';

  return {
    allowed: reason === null,
    reason,
    origin: originUrl?.origin || (originValue ? '[malformed]' : null),
    expectedOrigin: expectedUrl?.origin || '[invalid-config]',
    secFetchSite: String(headers['sec-fetch-site'] || '').slice(0, 40),
    isProduction: production
  };
}

function logOriginDiagnostic(result, path) {
  // Temporary diagnostics: origin metadata only. Never log bodies, cookies, tokens, or secrets.
  console.warn(JSON.stringify({
    event: 'auth_origin_diagnostic',
    path: String(path || '').slice(0, 100),
    origin: result.origin,
    expectedOrigin: result.expectedOrigin,
    secFetchSite: result.secFetchSite,
    isProduction: result.isProduction,
    allowed: result.allowed,
    reason: result.reason || (result.secFetchSite === 'cross-site' ? 'allowlisted_origin; sec-fetch-site_advisory' : 'origin_match')
  }));
}

function isAuthEndpoint(path) {
  return String(path || '').startsWith('/api/auth/') || String(path || '').startsWith('/.netlify/functions/auth-');
}

function getClientIp(headers = {}) {
  const xff = headers['x-nf-client-connection-ip'] || '';
  if (xff) return String(xff).split(',')[0].trim();
  return '127.0.0.1';
}

function parseJsonBody(reqCtx) {
  if (reqCtx.parsedBody !== undefined) return reqCtx.parsedBody;
  if (!reqCtx.body) return {};
  const str = reqCtx.isBase64Encoded
    ? Buffer.from(String(reqCtx.body), 'base64').toString('utf8')
    : String(reqCtx.body);
  if (!str.trim()) return {};
  try {
    return JSON.parse(str);
  } catch (_err) {
    throw new AppError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
}

function formatErrorResponse(err) {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      body: {
        error: {
          code: err.code,
          message: err.message,
          details: err.details || undefined
        }
      }
    };
  }

  if (err instanceof ZodError) {
    const details = err.issues.slice(0, 20).map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message
    }));
    return {
      statusCode: 400,
      body: {
        error: {
          code: 'VALIDATION_ERROR',
          message: details[0] ? details[0].message : 'Invalid request data.',
          details
        }
      }
    };
  }

  if (isDatabaseUnavailable(err)) {
    return {
      statusCode: 503,
      body: {
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Database is currently unavailable. Check the Netlify Database connection and PostgreSQL service.'
        }
      }
    };
  }

  if (err && err.code === '23505') {
    return {
      statusCode: 409,
      body: {
        error: {
          code: 'DUPLICATE_RECORD',
          message: 'A record with this unique value already exists.'
        }
      }
    };
  }

  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected server error occurred.'
      }
    }
  };
}

function createEndpoint(handlerFn, deps = {}) {
  return async function netlifyHandler(event) {
    const cfg = (deps.getConfig || getConfig)();
    const db = deps.db || createDb(() => getPool(cfg));

    const headers = normalizeHeaders(event.headers || {});
    const query = { ...(event.queryStringParameters || {}) };
    const isHttps = Boolean(
      cfg.isProduction ||
      String(headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
    );

    const reqCtx = {
      method: (event.httpMethod || 'GET').toUpperCase(),
      path: event.path || '/',
      headers,
      query,
      body: event.body || '',
      rawBody: event.rawBody || null,
      isBase64Encoded: Boolean(event.isBase64Encoded),
      ip: getClientIp(headers),
      isHttps,
      cfg,
      db,
      deps
    };

    try {
      const limit = reqCtx.path.endsWith('extract-image') ? 4 * 1024 * 1024 + 16384 : 1024 * 1024;
      if (Buffer.byteLength(reqCtx.body) > (reqCtx.isBase64Encoded ? Math.ceil(limit / 3) * 4 : limit)) {
        throw new AppError(413, 'REQUEST_TOO_LARGE', 'Request body is too large.');
      }
      if (!['GET','HEAD'].includes(reqCtx.method)) {
        const result = originCheck(headers, cfg);
        if (isAuthEndpoint(reqCtx.path) && (result.reason || result.secFetchSite === 'cross-site')) {
          logOriginDiagnostic(result, reqCtx.path);
        }
        if (!result.allowed) {
          if (!(isAuthEndpoint(reqCtx.path) && (result.reason || result.secFetchSite === 'cross-site'))) {
            logOriginDiagnostic(result, reqCtx.path);
          }
          throw new AppError(403,'INVALID_ORIGIN','Request origin is not allowed.');
        }
      }
      if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 200)) {
        throw new AppError(400,'INVALID_QUERY','Search must be at most 200 characters.');
      }
      if (query.status !== undefined && !['All','Unpaid','Paid','Packed','Delivered'].includes(query.status)) {
        throw new AppError(400,'INVALID_STATUS','Choose a valid order status.');
      }
      if (query.payment !== undefined && !['All','Paid','Unpaid','COD Pending'].includes(query.payment)) {
        throw new AppError(400,'INVALID_PAYMENT_FILTER','Choose a valid payment filter.');
      }
      if (query.fulfilment !== undefined && !['All','Pending','Packed','Delivered'].includes(query.fulfilment)) {
        throw new AppError(400,'INVALID_FULFILMENT_FILTER','Choose a valid fulfilment filter.');
      }
      if (query.limit !== undefined) {
        const lim = Number(query.limit);
        if (!Number.isInteger(lim) || lim < 1 || lim > 100) {
          throw new AppError(400, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100.');
        }
      }
      if (query.offset !== undefined) {
        const off = Number(query.offset);
        if (!Number.isInteger(off) || off < 0 || off > 1000000) {
          throw new AppError(400, 'INVALID_OFFSET', 'offset must be a non-negative integer.');
        }
      }
      const result = await handlerFn(reqCtx);
      const statusCode = result?.statusCode || 200;
      const resHeaders = {
        'Content-Type': result?.contentType || 'application/json; charset=utf-8',
        'Strict-Transport-Security': 'max-age=31536000',
          'X-Content-Type-Options':'nosniff',
          'X-Frame-Options':'DENY',
          'Referrer-Policy':'no-referrer',
          'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
          'Cache-Control': 'no-store',
        ...(result?.headers || {})
      };
      const multiValueHeaders = {};
      if (result?.cookies && result.cookies.length > 0) {
        multiValueHeaders['Set-Cookie'] = result.cookies;
      }

      const rawOut = result?.rawBody !== undefined
        ? result.rawBody
        : JSON.stringify(result?.body !== undefined ? result.body : { ok: true });

      return {
        statusCode,
        headers: resHeaders,
        ...(Object.keys(multiValueHeaders).length ? { multiValueHeaders } : {}),
        body: rawOut
      };
    } catch (err) {
      const formatted = formatErrorResponse(err);
      if (formatted.statusCode >= 500) {
        await Promise.all([
          logServerError(db, {
            endpoint: handlerFn.name || 'function',
            errorCode: formatted.body.error.code,
            message: formatted.body.error.code,
            userId: reqCtx.userId || null
          }),
          reportToSentry(cfg, err, {
            endpoint: handlerFn.name || 'function',
            errorCode: formatted.body.error.code
          })
        ]);
      }
      return {
        statusCode: formatted.statusCode,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Strict-Transport-Security': 'max-age=31536000',
          'X-Content-Type-Options':'nosniff',
          'X-Frame-Options':'DENY',
          'Referrer-Policy':'no-referrer',
          'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",
          'Cache-Control': 'no-store'
        },
        body: JSON.stringify(formatted.body)
      };
    }
  };
}

function extractPathId(reqCtx, segmentBeforeId = 'orders') {
  const parts = String(reqCtx.path || '').split('/').filter(Boolean);
  const idx = parts.lastIndexOf(segmentBeforeId);
  const id = idx !== -1 ? parts[idx+1] : reqCtx.query?.id;
  return require('zod').z.string().uuid().parse(id);
}

module.exports = {
  getClientIp,
  parseJsonBody,
  formatErrorResponse,
  createEndpoint,
  extractPathId
};
