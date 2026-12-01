-- CAN-6174 (plan CP-26): cloud models a user confirmed in place of model
-- steps a cloud run can't run as written, per run owner, workflow and
-- workflow schedule. A new operational table; nothing existing changes, and
-- it is not published to Datastream.

CREATE TABLE "cloud_run_model_choices" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "run_owner" VARCHAR(64) NOT NULL,
    "definition_id" VARCHAR(512) NOT NULL,
    "schedule_key" VARCHAR(512) NOT NULL DEFAULT '',
    "definition_content_hash" VARCHAR(64) NOT NULL,
    "policy_fingerprint" VARCHAR(64) NOT NULL,
    "choices" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_run_model_choices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_run_model_choices_scope_key" ON "cloud_run_model_choices"("user_id", "run_owner", "definition_id", "schedule_key");

ALTER TABLE "cloud_run_model_choices" ADD CONSTRAINT "cloud_run_model_choices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
