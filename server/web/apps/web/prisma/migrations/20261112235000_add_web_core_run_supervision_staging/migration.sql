-- The current incarnation's staging, encrypted at rest (CAN-6619 part 3),
-- so a worker that takes a run over keeps guarding what its runner sends.
ALTER TABLE "web_core_run_supervisions"
  ADD COLUMN "staging_incarnation_id" VARCHAR(128),
  ADD COLUMN "staging_envelope" TEXT,
  ADD COLUMN "staging_key_version" VARCHAR(32);
