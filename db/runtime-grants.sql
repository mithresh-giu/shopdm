-- Run as schema owner in a dedicated ShopDM database after migrations.
-- Create shopdm_runtime separately as a login without role memberships.
BEGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO shopdm_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON users, orders, customers, auth_sessions, email_tokens, rate_limits, error_logs TO shopdm_runtime;
GRANT SELECT, INSERT, UPDATE ON shops, extraction_jobs TO shopdm_runtime;
GRANT SELECT, UPDATE ON plans, feature_flags TO shopdm_runtime;
GRANT SELECT, INSERT ON admin_audit_logs TO shopdm_runtime;
COMMIT;

