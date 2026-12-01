-- Preserve paid sharing controls for migrated ECW subscribers. Idempotent so
-- reapplying the data migration cannot duplicate the JSON capability.
UPDATE "billing_plans"
SET "capabilities" = "capabilities" || '["data_sync_control"]'::jsonb
WHERE "key" IN ('legacy-starter', 'legacy-pro', 'legacy-ultra')
  AND NOT "capabilities" ? 'data_sync_control';
