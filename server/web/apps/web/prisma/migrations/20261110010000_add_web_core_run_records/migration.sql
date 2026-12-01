-- CAN-6162 (plan CP-17): durable web core operation and delegation records
-- for cloud runs. New operational tables only; nothing existing changes, and
-- none of them is published to Datastream.

CREATE TYPE "WebCoreOperationStatus" AS ENUM ('QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED');

CREATE TYPE "WebCoreDelegationState" AS ENUM ('PREPARED', 'DISPATCHED', 'RECONCILING', 'UNREACHABLE', 'COMPLETED', 'FAILED', 'CANCELLED');

CREATE TYPE "WebCoreDelegationResolution" AS ENUM ('REPLY', 'EXECUTOR_RECEIPT', 'NOT_STARTED', 'UNQUERYABLE', 'RESTART');

CREATE TYPE "WebCoreLeaseReleaseReason" AS ENUM ('PROCESS_ENDED', 'CHILD_TERMINAL', 'DRAINED', 'SUPERSEDED', 'EXPIRED', 'REVOKED', 'EXECUTOR_LOST');

CREATE TYPE "WebCoreAdmissionState" AS ENUM ('WAITING', 'ADMITTED', 'RELEASED');

CREATE TABLE "web_core_operations" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "kind" VARCHAR(512) NOT NULL,
    "status" "WebCoreOperationStatus" NOT NULL,
    "status_reason" VARCHAR(64),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "parent_id" INTEGER,
    "root_external_id" UUID NOT NULL,
    "authority_id" VARCHAR(512),
    "execution_target_id" VARCHAR(512),
    "runtime_delegation_id" VARCHAR(512),
    "scope" JSONB NOT NULL,
    "owner_kind" VARCHAR(16) NOT NULL,
    "owner_id" VARCHAR(512) NOT NULL,
    "origin" JSONB NOT NULL,
    "initiator_id" VARCHAR(512),
    "caller" VARCHAR(512),
    "idempotency_key" VARCHAR(512),
    "fingerprint" VARCHAR(64),
    "definition_content_hash" VARCHAR(512),
    "definition_package_digest" VARCHAR(512),
    "progress" DOUBLE PRECISION,
    "outcome" JSONB,
    "error" JSONB,
    "cancellation" JSONB,
    "restart" JSONB,
    "completed_at" TIMESTAMP(3),
    "last_event_sequence" BIGINT NOT NULL DEFAULT 0,
    "retain_until" TIMESTAMP(3),
    "outcome_expired" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_operations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_execution_targets" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "target_id" VARCHAR(512) NOT NULL,
    "catalog_kind" VARCHAR(32) NOT NULL,
    "profile" VARCHAR(16) NOT NULL,
    "lease_binding" VARCHAR(16) NOT NULL,
    "activation_delivery" VARCHAR(32) NOT NULL,
    "registered_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_execution_targets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_delegations" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "parent_operation_id" INTEGER NOT NULL,
    "child_operation_id" INTEGER NOT NULL,
    "root_external_id" UUID NOT NULL,
    "execution_target_id" INTEGER NOT NULL,
    "operation_name" VARCHAR(512) NOT NULL,
    "operation_version" INTEGER NOT NULL,
    "operation_idempotency" VARCHAR(16) NOT NULL,
    "idempotency_key" VARCHAR(512) NOT NULL,
    "executor_key" VARCHAR(512),
    "activation_delivery" VARCHAR(32) NOT NULL,
    "activation_digest" VARCHAR(71) NOT NULL,
    "secrets" JSONB NOT NULL,
    "state" "WebCoreDelegationState" NOT NULL DEFAULT 'PREPARED',
    "resolution" "WebCoreDelegationResolution",
    "lease_epoch" INTEGER NOT NULL DEFAULT 1,
    "dispatched_at" TIMESTAMP(3),
    "settled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_delegations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_delegation_leases" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "execution_target_id" INTEGER NOT NULL,
    "binding" VARCHAR(16) NOT NULL,
    "signal" VARCHAR(32) NOT NULL,
    "run_epoch" VARCHAR(512) NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "acquired_at" TIMESTAMP(3) NOT NULL,
    "renew_after_ms" INTEGER,
    "ttl_ms" INTEGER,
    "expires_at" TIMESTAMP(3),
    "last_renewed_at" TIMESTAMP(3),
    "last_renewed_by" VARCHAR(512),
    "released_at" TIMESTAMP(3),
    "release_reason" "WebCoreLeaseReleaseReason",
    "core_sandbox_id" VARCHAR(512),
    "core_process_id" VARCHAR(512),
    "runner_digest" VARCHAR(71),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_delegation_leases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_execution_events" (
    "id" BIGSERIAL NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "sequence" BIGINT NOT NULL,
    "source_runtime" VARCHAR(512) NOT NULL,
    "source_event_id" VARCHAR(512) NOT NULL,
    "type" VARCHAR(128) NOT NULL,
    "job_id" VARCHAR(512),
    "step_id" VARCHAR(512),
    "step_log_index" INTEGER,
    "payload" JSONB NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_execution_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_execution_artifacts" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "job_id" VARCHAR(512),
    "step_id" VARCHAR(512),
    "name" VARCHAR(256),
    "object_key" VARCHAR(1024) NOT NULL,
    "content_type" VARCHAR(256) NOT NULL,
    "byte_size" BIGINT NOT NULL,
    "sha256" VARCHAR(71) NOT NULL,
    "retain_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_execution_artifacts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_execution_checkpoints" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "delegation_id" INTEGER NOT NULL,
    "lease_epoch" INTEGER NOT NULL,
    "event_sequence" BIGINT NOT NULL,
    "reason" VARCHAR(32) NOT NULL,
    "object_key" VARCHAR(1024) NOT NULL,
    "byte_size" BIGINT NOT NULL,
    "sha256" VARCHAR(71) NOT NULL,
    "retain_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_execution_checkpoints_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "web_core_admission_queue_entries" (
    "id" SERIAL NOT NULL,
    "operation_id" INTEGER NOT NULL,
    "queue_key" VARCHAR(256) NOT NULL,
    "state" "WebCoreAdmissionState" NOT NULL DEFAULT 'WAITING',
    "enqueued_at" TIMESTAMP(3) NOT NULL,
    "admitted_at" TIMESTAMP(3),
    "released_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_admission_queue_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "web_core_operations_external_id_key" ON "web_core_operations"("external_id");

CREATE INDEX "web_core_operations_owner_kind_owner_id_created_at_idx" ON "web_core_operations"("owner_kind", "owner_id", "created_at");

CREATE INDEX "web_core_operations_parent_id_idx" ON "web_core_operations"("parent_id");

CREATE INDEX "web_core_operations_root_external_id_idx" ON "web_core_operations"("root_external_id");

CREATE INDEX "web_core_operations_retain_until_idx" ON "web_core_operations"("retain_until");

CREATE UNIQUE INDEX "web_core_operations_receipt_key" ON "web_core_operations"("caller", "kind", "idempotency_key");

CREATE UNIQUE INDEX "web_core_execution_targets_external_id_key" ON "web_core_execution_targets"("external_id");

CREATE UNIQUE INDEX "web_core_execution_targets_target_id_key" ON "web_core_execution_targets"("target_id");

CREATE UNIQUE INDEX "web_core_delegations_external_id_key" ON "web_core_delegations"("external_id");

CREATE UNIQUE INDEX "web_core_delegations_child_operation_id_key" ON "web_core_delegations"("child_operation_id");

CREATE INDEX "web_core_delegations_parent_operation_id_idx" ON "web_core_delegations"("parent_operation_id");

CREATE INDEX "web_core_delegations_execution_target_id_idx" ON "web_core_delegations"("execution_target_id");

CREATE UNIQUE INDEX "web_core_delegation_leases_external_id_key" ON "web_core_delegation_leases"("external_id");

CREATE INDEX "web_core_delegation_leases_execution_target_id_idx" ON "web_core_delegation_leases"("execution_target_id");

CREATE UNIQUE INDEX "web_core_delegation_leases_delegation_id_lease_epoch_key" ON "web_core_delegation_leases"("delegation_id", "lease_epoch");

CREATE INDEX "web_core_execution_events_operation_id_step_id_step_log_ind_idx" ON "web_core_execution_events"("operation_id", "step_id", "step_log_index");

CREATE UNIQUE INDEX "web_core_execution_events_operation_id_sequence_key" ON "web_core_execution_events"("operation_id", "sequence");

CREATE UNIQUE INDEX "web_core_execution_events_source_key" ON "web_core_execution_events"("delegation_id", "source_runtime", "lease_epoch", "source_event_id");

CREATE UNIQUE INDEX "web_core_execution_artifacts_external_id_key" ON "web_core_execution_artifacts"("external_id");

CREATE UNIQUE INDEX "web_core_execution_artifacts_object_key_key" ON "web_core_execution_artifacts"("object_key");

CREATE INDEX "web_core_execution_artifacts_operation_id_idx" ON "web_core_execution_artifacts"("operation_id");

CREATE INDEX "web_core_execution_artifacts_delegation_id_idx" ON "web_core_execution_artifacts"("delegation_id");

CREATE INDEX "web_core_execution_artifacts_retain_until_idx" ON "web_core_execution_artifacts"("retain_until");

CREATE UNIQUE INDEX "web_core_execution_checkpoints_external_id_key" ON "web_core_execution_checkpoints"("external_id");

CREATE UNIQUE INDEX "web_core_execution_checkpoints_object_key_key" ON "web_core_execution_checkpoints"("object_key");

CREATE INDEX "web_core_execution_checkpoints_operation_id_event_sequence_idx" ON "web_core_execution_checkpoints"("operation_id", "event_sequence");

CREATE INDEX "web_core_execution_checkpoints_delegation_id_idx" ON "web_core_execution_checkpoints"("delegation_id");

CREATE INDEX "web_core_execution_checkpoints_retain_until_idx" ON "web_core_execution_checkpoints"("retain_until");

CREATE UNIQUE INDEX "web_core_admission_queue_entries_operation_id_key" ON "web_core_admission_queue_entries"("operation_id");

CREATE INDEX "web_core_admission_queue_entries_queue_key_state_enqueued_a_idx" ON "web_core_admission_queue_entries"("queue_key", "state", "enqueued_at");

ALTER TABLE "web_core_operations" ADD CONSTRAINT "web_core_operations_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_delegations" ADD CONSTRAINT "web_core_delegations_parent_operation_id_fkey" FOREIGN KEY ("parent_operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_delegations" ADD CONSTRAINT "web_core_delegations_child_operation_id_fkey" FOREIGN KEY ("child_operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_delegations" ADD CONSTRAINT "web_core_delegations_execution_target_id_fkey" FOREIGN KEY ("execution_target_id") REFERENCES "web_core_execution_targets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "web_core_delegation_leases" ADD CONSTRAINT "web_core_delegation_leases_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_delegation_leases" ADD CONSTRAINT "web_core_delegation_leases_execution_target_id_fkey" FOREIGN KEY ("execution_target_id") REFERENCES "web_core_execution_targets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_events" ADD CONSTRAINT "web_core_execution_events_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_events" ADD CONSTRAINT "web_core_execution_events_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_artifacts" ADD CONSTRAINT "web_core_execution_artifacts_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_artifacts" ADD CONSTRAINT "web_core_execution_artifacts_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_checkpoints" ADD CONSTRAINT "web_core_execution_checkpoints_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_execution_checkpoints" ADD CONSTRAINT "web_core_execution_checkpoints_delegation_id_fkey" FOREIGN KEY ("delegation_id") REFERENCES "web_core_delegations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "web_core_admission_queue_entries" ADD CONSTRAINT "web_core_admission_queue_entries_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "web_core_operations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: Prisma cannot express these.

-- A receipt is all of caller, key and fingerprint, or none; a cloud run
-- carries its pinned definition; terminal work records when it finished.
ALTER TABLE "web_core_operations"
  ADD CONSTRAINT "web_core_operations_receipt_complete"
  CHECK (("caller" IS NULL) = ("idempotency_key" IS NULL)
    AND ("idempotency_key" IS NULL) = ("fingerprint" IS NULL)),
  ADD CONSTRAINT "web_core_operations_pipeline_run_pinned"
  CHECK ("kind" <> 'core.pipeline.run' OR "definition_content_hash" IS NOT NULL),
  ADD CONSTRAINT "web_core_operations_owner_kind"
  CHECK ("owner_kind" IN ('principal', 'organization', 'system')),
  ADD CONSTRAINT "web_core_operations_revision_positive"
  CHECK ("revision" >= 1),
  ADD CONSTRAINT "web_core_operations_progress_range"
  CHECK ("progress" IS NULL OR ("progress" >= 0 AND "progress" <= 1)),
  ADD CONSTRAINT "web_core_operations_completed_when_terminal"
  CHECK (("status" IN ('COMPLETED', 'FAILED', 'CANCELLED')) = ("completed_at" IS NOT NULL));

ALTER TABLE "web_core_delegations"
  ADD CONSTRAINT "web_core_delegations_lease_epoch_positive"
  CHECK ("lease_epoch" >= 1);

-- A lease epoch is positive; a released lease has a reason; a renewal has
-- its actor. At most one lease per delegation is unreleased.
ALTER TABLE "web_core_delegation_leases"
  ADD CONSTRAINT "web_core_delegation_leases_lease_epoch_positive"
  CHECK ("lease_epoch" >= 1),
  ADD CONSTRAINT "web_core_delegation_leases_release_has_reason"
  CHECK (("released_at" IS NULL) = ("release_reason" IS NULL)),
  ADD CONSTRAINT "web_core_delegation_leases_renewal_has_actor"
  CHECK (("last_renewed_at" IS NULL) = ("last_renewed_by" IS NULL));

CREATE UNIQUE INDEX "web_core_delegation_leases_held_key"
  ON "web_core_delegation_leases"("delegation_id")
  WHERE "released_at" IS NULL;

ALTER TABLE "web_core_execution_events"
  ADD CONSTRAINT "web_core_execution_events_sequence_positive"
  CHECK ("sequence" >= 1);
