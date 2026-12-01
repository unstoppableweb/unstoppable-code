ALTER TABLE "ai_credit_ledger_entries"
  ADD COLUMN "actor_user_id" INTEGER;

ALTER TABLE "ai_credit_ledger_entries"
  ADD CONSTRAINT "ai_credit_ledger_entries_actor_requires_organization_check"
  CHECK ("actor_user_id" IS NULL OR "organization_id" IS NOT NULL)
  NOT VALID;

ALTER TABLE "ai_credit_ledger_entries"
  VALIDATE CONSTRAINT "ai_credit_ledger_entries_actor_requires_organization_check";
