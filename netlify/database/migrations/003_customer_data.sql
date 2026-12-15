ALTER TABLE orders ADD COLUMN IF NOT EXISTS private_data TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_shop_phone ON orders (shop_id,phone);
CREATE INDEX IF NOT EXISTS idx_orders_shop_created_id ON orders (shop_id,created_at DESC,id DESC);
