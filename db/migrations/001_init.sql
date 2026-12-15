CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS plans (
  code TEXT PRIMARY KEY CHECK (code IN ('FREE_LAUNCH', 'FREE', 'PRO')),
  name TEXT NOT NULL,
  monthly_order_limit INTEGER,
  daily_ai_limit INTEGER NOT NULL DEFAULT 25,
  price_inr INTEGER NOT NULL DEFAULT 0,
  features_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER', 'ADMIN')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  plan_code TEXT NOT NULL DEFAULT 'FREE_LAUNCH' REFERENCES plans(code),
  is_founding_user BOOLEAN NOT NULL DEFAULT FALSE,
  two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS shops (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  shop_name TEXT NOT NULL,
  upi_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS extraction_jobs (
  id UUID PRIMARY KEY,
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('TEXT', 'IMAGE')),
  extraction_status TEXT NOT NULL CHECK (extraction_status IN ('PENDING', 'COMPLETED', 'FAILED')),
  extracted_data JSONB,
  confidence_data JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  order_code TEXT NOT NULL,
  client_order_id TEXT,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  product_name TEXT NOT NULL,
  size TEXT,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  total_price INTEGER NOT NULL CHECK (total_price >= 1),
  address TEXT,
  pincode TEXT,
  payment_method TEXT NOT NULL DEFAULT 'ONLINE_UPI' CHECK (payment_method IN ('ONLINE_UPI', 'COD')),
  payment_status TEXT NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PAID')),
  delivery_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'PACKED', 'DELIVERED')),
  source_job_id UUID REFERENCES extraction_jobs(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shop_id, client_order_id)
);

CREATE TABLE IF NOT EXISTS email_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_type TEXT NOT NULL CHECK (token_type IN ('VERIFY_EMAIL', 'RESET_PASSWORD', 'ADMIN_2FA')),
  token_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id UUID PRIMARY KEY,
  admin_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS error_logs (
  id UUID PRIMARY KEY,
  endpoint TEXT NOT NULL,
  error_code TEXT NOT NULL,
  message TEXT NOT NULL,
  user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_shop_created ON orders (shop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_shop_status ON orders (shop_id, payment_status, delivery_status);
CREATE INDEX IF NOT EXISTS idx_jobs_shop_created ON extraction_jobs (shop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tokens_user_type ON email_tokens (user_id, token_type);
CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_errors_created ON error_logs (created_at DESC);

INSERT INTO plans (code, name, monthly_order_limit, daily_ai_limit, price_inr, features_json)
VALUES
  ('FREE_LAUNCH', 'Free Launch', NULL, 25, 0, '{"aiExtraction":true,"csvExport":true,"customers":true,"unlimitedOrders":true}'::jsonb),
  ('FREE', 'Free Starter', 20, 10, 0, '{"aiExtraction":true,"csvExport":true,"customers":true,"unlimitedOrders":false}'::jsonb),
  ('PRO', 'ShopDM Pro', NULL, 100, 149, '{"aiExtraction":true,"csvExport":true,"customers":true,"unlimitedOrders":true}'::jsonb)
ON CONFLICT (code) DO NOTHING;

INSERT INTO feature_flags (key, enabled, value_json)
VALUES
  ('free_launch_mode', TRUE, '{"description":"Free for all sellers at launch with daily AI cap"}'::jsonb),
  ('ai_enabled', TRUE, '{"description":"Global AI extraction kill switch"}'::jsonb),
  ('announcement_banner', FALSE, '{"text":""}'::jsonb)
ON CONFLICT (key) DO NOTHING;
