# Release status - 15 December 2026

Local app running with an embedded PostgreSQL database. Public launch remains pending. No external mail, AI calls, hosted database operations or deployment during local validation.

## Current local checkpoint

On-device screenshot reading was added for English and Tamil. Tesseract worker, core and language data ship in the public build, and are included in the service-worker app shell for offline reads. Gemini is optional.

Encrypted recovery archives use a separate 256-bit backup key, authenticate before restore, retain 14 verified archives, and are created daily by the local server. Restore verifies table counts and decrypts customer records before completing. An API regression exercises archive creation, restore and rejection of an invalid key.

Gemini defaults now use gemini-3.5-flash-lite. Google documents that gemini-2.5-flash was deprecated and routes automatically after 1 December 2026. Source: https://ai.google.dev/gemini-api/docs/deprecations

Local seller signup starts a session immediately. Browser tests cover refresh, logout, an incorrect password and successful login without a verification file. Hosted verification and admin challenges remain enabled.

Final local run on 14 December 2026 passed 27 of 27 tests with no skips. The build published 24 files, and the running health endpoint returned HTTP 200 with dbConnected true.

- The Node server builds and serves the same static assets as Netlify, with a loopback listener and a local-only file inbox. The restart test uses a temporary on-disk database, verifies signed-in access after restart and checks password reset revocation.
- Seller checks include signup, import, order retries, delivery and payment changes, search, CSV downloads, and clearing screenshots. The admin flow covers email challenge, claim, announcement and suspension. Chromium exercised the 360px and 1440px layouts. A separate offline reload and retry succeeded on the running server.
- Order names, phones, addresses and PIN codes use authenticated encryption with a version marker and per-shop phone lookup. Tests cover migration of existing orders, altered shop identity, search, export and deletion. Local maintenance runs at startup. Hosted retention, independently stored backups, key rotation, recovery and monitoring remain open.
- Dashboard totals run in SQL. Order and AI reservations lock the shop while checking limits. Concurrent orders competing for one slot returned one success and one limit response. AI is limited to one pending extraction per shop with stale work expiry and a provider timeout. Large-shop list pagination and live provider behavior are still unverified.
- The static build checks its allowlist, JavaScript syntax and common secrets. Dependency audit reported zero known vulnerabilities. This does not cover Git history, third-party provider security or hosted load.
- See README.md for local setup, owner configuration and staging instructions. Live email delivery and Gemini screenshot extraction need provider credentials. Before public launch verify hosted migrations and permissions, Netlify routing and cookies, privacy and retention, backup restoration, recovery alerts and capacity.

## Historical test runs

The older milestone notes below predate the current local checkpoint.

## M1 local results

- DONE — npm run build published 13 allowed static files. tests/unit/hosting.test.js checked handler coverage for all 28 Functions, TLS options, migration rollback using a simulated client, HTTP 503 during database failure, and branch guards.
- DONE — 11 unit tests and 4 in-process API suites passed. pg-mem applied the initial SQL schema. These checks do not establish live Postgres compatibility or external provider delivery.
- PARTLY — npm test reported 15 passes and 1 failure out of 16. Edge exited at browserType.launch. Initial TCP API attempts failed with EACCES on loopback. API tests now invoke the local request listener directly. Browser tests still require a working browser and loopback.
- NOT VERIFIED — db/runtime-grants.sql and db/migrate.js against Neon. No database credentials supplied. Do not use production data.



## M2 local results

- DONE - npm run build published 15 allowlisted assets. Both application scripts parsed and the published pages passed static checks for external scripts, no localStorage writes and no innerHTML assignment. The legacy read and post-import removal are retained.
- DONE - 12 unit tests and 5 API suites passed in the latest npm test. The API tests use pg-mem with 001_init and 002_sessions, an in-process request listener, and mail and AI substitutes. They cover reserved registration, admin setup, mandatory email challenges, code reuse, role and configured email checks, seller isolation for reads, edits, status changes and deletes, password reset revocation, rate limiting, strict secure cookies, refresh rotation, cross-origin rejection and logout across devices.
- PARTLY - npm test returned 17 passed and 1 failed. Edge closed during browserType.launch before any Playwright assertions. Chromium is not installed in the Playwright cache. The admin E2E flow now expects a second factor.
- NOT VERIFIED - Netlify headers and redirects, real PostgreSQL migration and permissions, refresh concurrency, live Brevo verification, reset and login alerts. No hosted traffic was generated.
- NOT DONE - M3 completion and remaining release gates. SECURITY.md contains the access matrix. README.md includes the initial admin procedure.

## M3 seller checkpoint

- DONE - node --test tests/unit/*.test.js tests/api/*.test.js passed 23/23 (16 unit, 6 in-process API and 1 embedded PostgreSQL). The build test published 24 assets.
- DONE - tests/api/api.test.js verified concurrent requests returned the same seller order, reused IDs with changed data returned 409, and a stale shop header blocked a write. Checked payment transitions, changed totals, cash collected after delivery, paid imports, dashboard totals, customer grouping, filtered search, editing, deletion, CSV, shop settings and tenant boundaries.
- DONE - tests/unit/seller.test.js ran the actual frontend functions in an isolated JavaScript context. Checked double taps, unchanged retries, a new intentional order, WhatsApp encoding, and 201 legacy orders with an interruption and retry. Local data cleared only after both batches were acknowledged. tests/unit/core.test.js covered the masked-number example.
- DONE - tests/api/postgres.test.js applied the SQL migrations and grants to in-memory PGlite, checked denial of migration-table writes under shopdm_runtime, exercised authenticated seller writes, export and account deletion cascades. No hosted PostgreSQL credentials used.
- PARTLY - text and screenshot APIs passed with substituted Gemini responses and simulated failures. Tests verified that reading a chat alone created no order and persisted no extraction payload. Browser preview removal, actual OCR quality, third-party data handling and delivery of WhatsApp messages remain unverified.
- NOT VERIFIED - Playwright timed out launching Edge at 15 seconds before page assertions. The combined run before the new embedded PostgreSQL test reported 22 passes and this one failure. No hosted deployment, load or provider calls.
- NOT DONE - remaining release gates including customer field encryption. Do not deploy to production. Next milestone is M4.
