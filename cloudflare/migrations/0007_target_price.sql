-- A null target keeps the subscription's original price as the default.
ALTER TABLE user_sub_good ADD COLUMN target_price INTEGER
  CHECK (target_price IS NULL OR (typeof(target_price) = 'integer' AND target_price > 0 AND target_price <= 9007199254740991));
