# ShopDM — The Parcel Desk

Serverless SaaS order tracker and AI DM extractor built for Indian Instagram and WhatsApp sellers.

- **Frontend**: Static HTML/CSS/JS compiled via `npm run build` into `dist/` (strict CSP with external scripts, bundled `@fontsource*` typography, and offline Tesseract English/Tamil OCR assets + service worker PWA).
- **Backend**: Netlify Functions (`netlify/functions/*`) with `/api/*` redirects in `netlify.toml`, `httpOnly` rotating sessions, AES-256-GCM field encryption, and DB-backed rate limiting.
- **Database**: Netlify Database/PostgreSQL in production with additive SQL migrations in `netlify/database/migrations/`; embedded `@electric-sql/pglite` is for local development only.

---

## 1. Installation & Local Development

Prerequisites: **Node.js 22.12+** and **npm**.

```bash
npm ci
npm run build
npm start
```

Open [http://127.0.0.1:8888](http://127.0.0.1:8888) (and [http://127.0.0.1:8888/admin](http://127.0.0.1:8888/admin) for the admin console).

- With no `.env` `DATABASE_URL` or `EMAIL_API_KEY`, `npm start` launches an embedded local PostgreSQL (`@electric-sql/pglite`) store and writes verification/reset/2FA messages to a local inbox file (`%LOCALAPPDATA%\ShopDM\inbox.html` on Windows or `~/.local/share/ShopDM/inbox.html` on Linux/macOS).
- Run `npm run test:unit`, `npm run test:api`, `npm run test:e2e`, or `npm test` to execute the full test suite (`pg-mem`, `PGlite`, in-process handlers, loopback HTTP, and Playwright Edge/Chromium).

---

## 2. Environment Variables

Configure secrets **only** in local `.env` (for dev/migrations) or in **Netlify Site Settings -> Environment variables**. Never expose secrets or personal emails in frontend files or git.

| Variable | Required in Prod | Description |
|---|---|---|
| `NODE_ENV` | Yes | Set to `production` on Netlify staging and production. |
| `SHOPDM_ENV` | Yes | Branch safety lock (`staging` for `staging` branch, `production` for `main`). |
| `APP_URL` | Yes | Exact canonical HTTPS origin (e.g. `https://app.yourdomain.com`). |
| `DATABASE_URL` | Local/external PostgreSQL only | Optional direct PostgreSQL URL for local development. Netlify production uses its supported Database connection API. |
| `MIGRATION_DATABASE_URL` | Migration shell only | Direct schema-owner URL for manual migrations only. Do not put it in Netlify Functions or commit it. Netlify Database migrations are deployed from `netlify/database/migrations/`. |
| `JWT_SECRET` | Yes | Random high-entropy secret (>= 32 bytes) for short-lived access JWTs. |
| `ENCRYPTION_KEY` | Yes | 64 hex characters (32 bytes) for AES-256-GCM encryption of customer and account phone fields. Keep stable; rotating it makes stored encrypted values unreadable. |
| `BACKUP_KEY` | Backups | Separate 64 hex character key for encrypted database snapshots (`npm run backup:external`). |
| `SHOPDM_BACKUP_DIR` | Backups | Directory path for encrypted backup archives. |
| `GOOGLE_CLIENT_ID` | Google Sign-In | Public Web OAuth Client ID (`*.apps.googleusercontent.com`). No client secret is needed or used. |
| `GEMINI_API_KEY` | AI extraction | Google Gemini API key (server-side only). |
| `GEMINI_TEXT_MODEL` / `GEMINI_VISION_MODEL` | Optional | Defaults to configured Gemini model (`gemini-3.5-flash-lite` or current Gemini 2.x/3.x Flash). |
| `EMAIL_API_KEY` | Yes | Brevo transactional SMTP/API key for verification, password resets, 2FA, and login alerts. |
| `EMAIL_FROM` / `EMAIL_FROM_NAME` | Yes | Verified Brevo sender email and display name. |
| `MSG91_AUTH_KEY` | SMS | MSG91 server-side authentication key. Required for SMS OTP delivery. |
| `MSG91_OTP_TEMPLATE_ID` | SMS | Approved MSG91 OTP template ID. Required for signup phone verification, SMS password recovery and optional SMS 2FA. |
| `ADMIN_EMAIL` | Yes | Email address authorized to register/claim initial Admin privileges. |
| `ADMIN_SETUP_TOKEN` | Initial setup / Cleanup | High-entropy token required for first admin setup and `/api/admin/cleanup`. Protect carefully. |
| `SENTRY_DSN` | Recommended | Sentry DSN for server-side >=500 exception envelope reporting (never includes PII/cookies). |

---

## 3. Production Database (Netlify Database)

1. In the Netlify site, open **Data & Storage → Database** and use the existing PostgreSQL database attached to this site.
2. Keep database credentials in Netlify's managed connection. ShopDM uses `@netlify/database` from Functions and does not use local PGlite as production storage.
3. Native schema migrations are additive and live in `netlify/database/migrations/`. Review every new migration before a production deploy; deployment applies those migrations to the connected database.
4. After deployment, verify `GET /api/health` returns `200` and `"dbConnected": true` before using registration or login.

---

## 4. Google OAuth 2.0 Setup

1. Open [Google Auth Platform -> Clients](https://console.cloud.google.com/auth/clients) and create a **Web application** OAuth client.
2. Under **Authorized JavaScript origins**, add your exact origins:
   - Production: `https://yourdomain.com`
   - Staging: `https://staging--yoursite.netlify.app`
   - Local testing: `http://127.0.0.1:8888` and `http://localhost:8888`
3. Leave redirect URIs empty (ShopDM uses Google Identity Services verified ID tokens directly via `POST /api/auth/google`).
4. Set `GOOGLE_CLIENT_ID` in Netlify Functions / `.env`. Never put any Google client secret in frontend code.

---

## 5. Netlify Deployment Steps

1. Push the repository cleanly to a private GitHub repository (`main` for production, `staging` for staging).
2. Connect Netlify to the repository (`netlify.toml` sets `command = "npm run build"`, `publish = "dist"`, `functions = "netlify/functions"`). Disable branch deploys/deploy previews so strict `APP_URL` and CSP rules stay consistent.
3. Add all production environment variables listed in Section 2 to Netlify (**Functions & Builds**).
4. Deploy and verify `GET https://yourdomain.com/api/health` returns `200 OK` with `"dbConnected": true`.
5. Configure your custom domain and HTTPS certificate in Netlify **Domain management**, then update `APP_URL` and Google Authorized JavaScript origins to match the final HTTPS domain.

---

## 6. First Admin Setup (`/admin`)

1. Ensure `ADMIN_EMAIL` and `ADMIN_SETUP_TOKEN` are set on the deployed site before signing up.
2. Open the main app -> **Sign Up**, expand **Administrator registration only**, enter `ADMIN_SETUP_TOKEN`, register using `ADMIN_EMAIL`, and verify your email link/code.
3. Open `/admin`, sign in with your password and 6-digit email 2FA code, then submit `ADMIN_SETUP_TOKEN` to claim initial Admin access.
4. Confirm you can inspect Overview, Users, Flags (`free_launch_mode`, `ai_enabled`, `announcement_banner`), and Audit/Error logs.

---

## 7. Backup, Recovery & Maintenance Cleanup

- **Create encrypted external snapshot** (`ENCRYPTION_KEY` + `BACKUP_KEY` + `DATABASE_URL` + `SHOPDM_BACKUP_DIR` set):
  ```bash
  npm run backup:external
  ```
- **Verify or restore an archive with `BACKUP_KEY`** (rotates 14 verified AES-256-GCM snapshots):
  ```bash
  BACKUP_KEY=<64-hex-chars> node scripts/recovery.js verify path/to/archive.backup
  BACKUP_KEY=<64-hex-chars> node scripts/recovery.js restore C:\clean-restore-dir path/to/archive.backup
  ```
- **Hosted maintenance cleanup**: Trigger `POST /api/admin/cleanup` daily (via cron / GitHub Actions with `X-Cleanup-Token: <ADMIN_SETUP_TOKEN>` or logged-in Admin) to purge expired `auth_sessions`, expired `email_tokens`, old `rate_limits`, 30-day `error_logs`, and timed-out `PENDING` extraction jobs.
