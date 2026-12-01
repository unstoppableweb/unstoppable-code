ALTER TABLE "organization_configs"
ADD COLUMN "enforce_member_model_policy" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "blocked_model_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "reviewed_model_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "billing_plans"
SET "capabilities" = '[]'::jsonb
WHERE "key" = 'free';

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","priority_support","remote_control"]'::jsonb
WHERE "key" = 'individual';

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control","enforce_sharing_transcripts","enforce_sharing_plans","enforce_sharing_summaries"]'::jsonb
WHERE "key" = 'business';

UPDATE "billing_plans"
SET "capabilities" = '["data_sync_control","teams","org_credit_pool","remote_control","enforce_sharing_transcripts","enforce_sharing_plans","enforce_sharing_summaries","enforce_sharing_metadata","enforce_model_policy"]'::jsonb
WHERE "key" = 'enterprise';
