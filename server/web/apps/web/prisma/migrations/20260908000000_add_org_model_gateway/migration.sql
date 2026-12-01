ALTER TABLE "organization_configs"
  ADD COLUMN "enforce_member_model_gateway" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "model_gateway_base_url" TEXT,
  ADD COLUMN "model_gateway_models" JSONB,
  ADD COLUMN "model_gateway_enforced" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "model_gateway_prompt_cache_passthrough" BOOLEAN NOT NULL DEFAULT true;

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control","enforce_sharing_transcripts","enforce_sharing_plans","enforce_sharing_summaries","enforce_sharing_metadata","enforce_model_policy","custom_model_gateway"]'::jsonb
WHERE "key" = 'enterprise';
