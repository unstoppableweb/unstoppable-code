-- Additive metadata: deploy before application code selects the new column.
ALTER TABLE "marketplace_plugins" ADD COLUMN "harness_compatibility" JSONB;
