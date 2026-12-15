const fs = require('fs');
const path = require('path');
const http = require('http');
const { build, publicFiles } = require('./scripts/build');
const { createEndpoint } = require('./lib/http');
const auth = require('./lib/handlers/authHandlers');
const seller = require('./lib/handlers/sellerHandlers');
const ai = require('./lib/handlers/aiHandlers');
const admin = require('./lib/handlers/adminHandlers');

const MIME_TYPES = {
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

function createLocalDevServer(deps = {}) {
  build();
  const policy = fs.readFileSync(path.join(__dirname,'netlify.toml'),'utf8')
    .match(/Content-Security-Policy = "([^"]+)"/)[1];
  const routes = [
    ['^/api/health$', auth.handleHealth],
    ['^/api/auth/register$', auth.handleRegister],
    ['^/api/auth/login$', auth.handleLogin],
    ['^/api/auth/google$', auth.handleGoogle],
    ['^/api/auth/verify-email$', auth.handleVerifyEmail],
    ['^/api/auth/resend-verification$', auth.handleResendVerification],
    ['^/api/auth/phone/signup/send$', auth.handleSignupPhoneSend],
    ['^/api/auth/phone/signup/verify$', auth.handleSignupPhoneVerify],
    ['^/api/auth/phone$', auth.handlePhoneSetup],
    ['^/api/auth/phone/verify$', auth.handlePhoneVerify],
    ['^/api/auth/forgot-password$', auth.handleForgotPassword],
    ['^/api/auth/reset-password$', auth.handleResetPassword],
    ['^/api/auth/2fa/verify$', auth.handleTwoFactorVerify],
    ['^/api/auth/2fa/toggle$', auth.handleTwoFactorToggle],
    ['^/api/auth/refresh$', require('./lib/sessions').handleRefresh],
    ['^/api/auth/logout$', auth.handleLogout],
    ['^/api/auth/me$', auth.handleMe],
    ['^/api/auth/account$', auth.handleDeleteAccount],
    ['^/api/shop$', seller.handleShop],
    ['^/api/dashboard/stats$', seller.handleDashboardStats],
    ['^/api/customers/([^/]+)$', seller.handleCustomerById],
    ['^/api/customers$', seller.handleCustomers],
    ['^/api/orders/import$', seller.handleImportOrders],
    ['^/api/orders/export$', seller.handleExportOrdersCsv],
    ['^/api/orders/([^/]+)/status$', seller.handleOrderStatus],
    ['^/api/orders/([^/]+)$', seller.handleOrderById],
    ['^/api/orders$', seller.handleOrders],
    ['^/api/ai/extract-text$', ai.handleExtractText],
    ['^/api/ai/extract-image$', ai.handleExtractImage],
    ['^/api/admin/claim$', admin.handleClaimAdmin],
    ['^/api/admin/overview$', admin.handleAdminOverview],
    ['^/api/admin/users/([^/]+)/action$', admin.handleAdminUserAction],
    ['^/api/admin/users$', admin.handleAdminUsers],
    ['^/api/admin/settings$', admin.handleAdminSettings],
    ['^/api/admin/logs$', admin.handleAdminLogs],
    ['^/api/admin/cleanup$', require('./netlify/functions/cleanup').handleCleanup]
  ].map(([pattern, fn]) => ({ regex: new RegExp(pattern), endpoint: createEndpoint(fn, deps) }));

  async function serve(req, res) {
    if (!/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(req.headers.host || '') || !/^\/(?!\/)/.test(req.url)) {
      res.writeHead(400, {});
      return res.end('Invalid local request');
    }
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/')) {
      const chunks = [];
      const limit = pathname === '/api/ai/extract-image' ? 4 * 1024 * 1024 + 16384 : 1024 * 1024;
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > limit) {
          res.writeHead(413, {'Content-Type':'application/json', 'Connection':'close'});
          return res.end(JSON.stringify({error:{code:'REQUEST_TOO_LARGE',message:'Request body is too large.'}}));
        }
        chunks.push(chunk);
      }
      const rawBuf = Buffer.concat(chunks);

      const query = {};
      parsedUrl.searchParams.forEach((v, k) => { query[k] = v; });

      const matched = routes.find((r) => r.regex.test(pathname));
      if (!matched) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'API_NOT_FOUND', message: 'API endpoint not found.' } }));
        return;
      }

      const event = {
        httpMethod: req.method,
        path: pathname,
        headers: { ...req.headers, 'x-nf-client-connection-ip': '127.0.0.1' },
        queryStringParameters: query,
        body: rawBuf.toString('base64'),
        rawBody: rawBuf,
        isBase64Encoded: true
      };

      const result = await matched.endpoint(event);
      const headers = { ...(result.headers || {}) };
      if (result.multiValueHeaders && result.multiValueHeaders['Set-Cookie']) {
        res.setHeader('Set-Cookie', result.multiValueHeaders['Set-Cookie']);
      }
      res.writeHead(result.statusCode || 200, headers);
      res.end(result.body || '');
      return;
    }

    // Static page redirects matching netlify.toml
    const staticMap = {
      '/': 'index.html',
      '/admin': 'admin.html',
      '/privacy': 'privacy.html',
      '/terms': 'terms.html'
    };
    const relPath = (staticMap[pathname] || pathname.replace(/^\/+/, ''));
    const safePath = path.resolve(__dirname, 'dist', relPath);
    if (!publicFiles.includes(relPath)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(safePath, (err, content) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Content-Security-Policy': policy,
        'Cache-Control': 'no-cache',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups'
      });
      res.end(content);
    });
  }

  return http.createServer((req,res) => serve(req,res).catch(() => {
    if (!res.headersSent) res.writeHead(400, {'Content-Type':'text/plain'});
    res.end('Invalid request');
  }));
}

if (require.main === module) {
  require('./scripts/local').start(createLocalDevServer).catch(error => {
    console.error('ShopDM startup failed.', error.message);
    process.exitCode = 1;
  });
}

module.exports = { createLocalDevServer };
