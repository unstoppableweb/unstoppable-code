-- Operational admin reasons/payloads: intentionally excluded from Datastream.
CREATE TABLE "admin_audit_events" (
  "id" SERIAL NOT NULL, "external_id" UUID NOT NULL,
  "action" VARCHAR(64) NOT NULL, "actor_user_id" INTEGER,
  "actor_via" VARCHAR(16) NOT NULL, "reason" VARCHAR(500) NOT NULL,
  "target_user_ids" INTEGER[] NOT NULL, "payload" JSONB NOT NULL,
  "idempotency_key" VARCHAR(128),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "admin_audit_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "admin_audit_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id")
    REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "admin_audit_events_external_id_key" ON "admin_audit_events"("external_id");
CREATE UNIQUE INDEX "admin_audit_events_action_idempotency_key_key" ON "admin_audit_events"("action", "idempotency_key");
CREATE INDEX "admin_audit_events_created_at_idx" ON "admin_audit_events"("created_at");
CREATE INDEX "admin_audit_events_target_user_ids_idx" ON "admin_audit_events" USING GIN ("target_user_ids");
