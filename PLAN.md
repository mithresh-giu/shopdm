# ShopDM release plan

Work in order. Record execution evidence in PROGRESS.md after each milestone. Run npm test after each change group. Keep hosted checks separate and warn before consuming quotas. No deployment until the release gates pass.

1. M1 Preserve existing Netlify Functions and SQL migrations. Isolate public build, verify routing, require authenticated TLS, separate staging and production credentials and document runtime grants. Test build, local handlers and migration behavior.
2. M2 Replace long JWT sessions with revocable rotating sessions, enforce admin verification and second factor, rate limits and browser protections. Test the access matrix.
3. M3 Verify tenant-scoped seller workflows, import, idempotency, payments, extraction and export in browser and API tests.
4. M4 Check admin controls, plan enforcement, flags, audit and errors against actual database state.
5. M5 Validate Parcel Desk interactions, accessibility, offline behavior, motion fallbacks and layouts at 360 and 1440.
6. M6 Encrypt private fields with versioned keys, migrate existing data, test retention and deletion and align policies.
7. M7 Bound queries and AI work, implement caps and backoff, exercise failure paths.
8. M8 Run local regression and defensive checks. Gate builds on secret scanning. Keep hosted testing isolated to dedicated staging with explicit quota review. Record measurements and scaling decisions.
9. M9 Configure independent encrypted backups, retention, restore verification, monitoring, alerts and runbook. Document staging recovery evidence.
10. M10 Reconcile deployment instructions, security documentation, evidence, release blockers and owner tasks.

Observed baseline differs from old README. Root contains an existing serverless app, no backend folder or Git metadata. Preserve the existing implementation and verify it incrementally.
