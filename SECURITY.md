# ShopDM security and access matrix

All paths below start with /api. Hosted sellers must have a verified, active account. Only the loopback server with embedded storage and local mail permits active sellers to use unverified email identifiers. It never marks those emails verified on signup. Reserved accounts and administrators still require mailbox verification, and enabled second factors still apply. An admin must also have the current ADMIN_EMAIL, the ADMIN database role and a session that completed the email challenge. The /admin HTML shell is public and contains no private data. All protected reads and mutations are checked in Functions. Admin seller routes still operate on the admin's own shop.

| Endpoint | Guest | Seller | Admin |
|---|---|---|---|
| GET health | Public | Public | Public |
| POST auth/register, auth/login, auth/resend-verification, auth/forgot-password | Public, limited | Same | Same |
| POST auth/verify-email, auth/reset-password | Matching email token | Same | Same |
| POST auth/2fa/verify | Signed challenge and matching code | Same | Same |
| POST auth/refresh | Valid refresh cookie | Same | Same |
| POST auth/logout | Clears cookies | Revoke all devices with valid refresh | Same |
| GET auth/me, POST auth/2fa/toggle | Deny | Own | Own, cannot disable |
| DELETE or POST auth/account | Deny | Own with password | Own with password |
| GET or PUT shop | Deny | Own | Own |
| GET dashboard/stats, customers, orders, orders/export | Deny | Own | Own |
| POST orders, orders/import, ai/extract-text, ai/extract-image | Deny | Own | Own |
| GET, PUT or DELETE orders/:id and PATCH orders/:id/status | Deny | Own, otherwise 404 | Own, otherwise 404 |
| POST admin/claim | Deny | Reserved verified email, MFA, setup token and no existing admin | Already claimed |
| GET admin/overview, admin/users, admin/logs | Deny | Deny | Allowed |
| POST or PUT admin/settings | Deny | Deny | Allowed |
| PATCH, POST or DELETE admin/users/:id/action | Deny | Deny | Allowed with action validation |
| POST admin/cleanup | Deny | Deny | Admin session or `X-Cleanup-Token` matching `ADMIN_SETUP_TOKEN` |

## Operational settings

- Use a unique, random JWT_SECRET of 32 bytes or more per site. Rotate it during a compromise and invalidate auth_sessions and pending email tokens. Never put database owner credentials in Netlify.
- Access tokens expire in 15 minutes. Refresh credentials are random, hashed in Postgres, replaced on each renewal and expire 30 days from login. All sessions are invalidated by password reset, suspension or logout with a current refresh cookie. Old JWT-only sessions require fresh login after migration.
- Hosted writes require an exact HTTPS APP_URL origin. Use the canonical site domain. Set NODE_ENV=production on staging and production. Local HTTP development is loopback only.
- The login window permits 10 attempts per normalized email and 40 per platform-reported IP every 15 minutes. Successful attempts also count. Email codes expire after 10 minutes and permit five incorrect entries. Only a provider-independent event is logged when a new-login alert fails. Do not log headers, URLs with private parameters, request bodies or upstream response bodies.
- Passwords use bcrypt cost 12. New passwords must fit 72 UTF-8 bytes. Keep the Brevo account and administrator mailbox protected with their own MFA. Email is the second factor and also a recovery channel.
- Build publishes external application scripts. Inline JavaScript is blocked. Inline styling remains permitted for the current layouts. Check the deployed headers, actual cookies, and email delivery on isolated staging before launch.
- The in-process API tests exercise authorization with simulated providers. They do not replace real PostgreSQL concurrency tests, provider checks, a browser run or a release review. Order contact fields use AES-256-GCM with a fresh IV and shop and order identifiers as authenticated data. An HMAC supports exact phone lookup. Account metadata, UPI IDs, product details and prices are outside that protection. Retain the encryption key separately from hosted backups. Local keys share the database directory, so protect access to the computer. The local inbox is for single-user development. Startup clears expired local sessions and tokens, day-old rate counters and error logs older than 30 days. Hosted maintenance and recovery drills remain pending.
