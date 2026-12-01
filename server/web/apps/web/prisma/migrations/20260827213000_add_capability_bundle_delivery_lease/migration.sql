-- Serialize bundle-bearing message handoffs per chat without holding a
-- database transaction open while blobs synchronize or Core accepts a turn.
-- Expiry recovers pre-handoff crashes only. Once acceptance may be unknown,
-- the evidence row remains until an exact audited admin resolution.
CREATE TABLE "cloud_capability_bundle_delivery_leases" (
  "chat_id" INTEGER NOT NULL,
  "lease_id" UUID NOT NULL,
  "staged_digest" VARCHAR(64) NOT NULL,
  "delivered_digest" VARCHAR(64),
  "source_kind" VARCHAR(16),
  "source_retry_pending" BOOLEAN,
  "state_version" INTEGER NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "acceptance_unknown_at" TIMESTAMP(3),
  "acceptance_unknown_reason" VARCHAR(128),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "cloud_capability_bundle_delivery_leases_pkey" PRIMARY KEY ("chat_id"),
  CONSTRAINT "cloud_capability_bundle_delivery_leases_lease_id_key" UNIQUE ("lease_id"),
  CONSTRAINT "cloud_capability_bundle_delivery_leases_unknown_evidence" CHECK (
    (
      "acceptance_unknown_at" IS NULL
      AND "acceptance_unknown_reason" IS NULL
      AND "delivered_digest" IS NULL
      AND "source_kind" IS NULL
      AND "source_retry_pending" IS NULL
    )
    OR (
      "acceptance_unknown_at" IS NOT NULL
      AND "acceptance_unknown_reason" IS NOT NULL
      AND "delivered_digest" IS NOT NULL
      AND "source_kind" IN ('pending', 'retry')
      AND "source_retry_pending" IS NOT NULL
    )
  ),
  CONSTRAINT "cloud_capability_bundle_delivery_leases_chat_id_fkey"
    FOREIGN KEY ("chat_id") REFERENCES "cloud_chats"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "cloud_capability_bundle_delivery_leases_expires_at_idx"
ON "cloud_capability_bundle_delivery_leases"("expires_at");

CREATE INDEX "cloud_capability_bundle_delivery_leases_unknown_at_idx"
ON "cloud_capability_bundle_delivery_leases"("acceptance_unknown_at");

-- Mixed-version writers do not know the evidence columns. Once a current
-- sender hides the legacy-visible digest, prevent every old UPDATE from
-- recreating or changing capability state until the exact evidence row is
-- resolved. The resolver deletes the fenced row and mutates the chat in the
-- same transaction; rollback restores both, so no session GUC bypass exists.
CREATE FUNCTION guard_unknown_capability_bundle_delivery()
RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM cloud_capability_bundle_delivery_leases AS delivery
    WHERE delivery.chat_id = OLD.id
      AND delivery.acceptance_unknown_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'capability bundle delivery acceptance is unresolved'
      USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER cloud_chats_guard_unknown_capability_delivery
BEFORE UPDATE OF
  active_capability_bundle_digest,
  pending_capability_bundle_digest,
  retry_capability_bundle_digest,
  pending_capability_bundle_retry,
  capability_retry_writer_epoch,
  capability_bundle_state_version
ON cloud_chats
FOR EACH ROW
WHEN (
  OLD.active_capability_bundle_digest IS DISTINCT FROM NEW.active_capability_bundle_digest
  OR OLD.pending_capability_bundle_digest IS DISTINCT FROM NEW.pending_capability_bundle_digest
  OR OLD.retry_capability_bundle_digest IS DISTINCT FROM NEW.retry_capability_bundle_digest
  OR OLD.pending_capability_bundle_retry IS DISTINCT FROM NEW.pending_capability_bundle_retry
  OR OLD.capability_retry_writer_epoch IS DISTINCT FROM NEW.capability_retry_writer_epoch
  OR OLD.capability_bundle_state_version IS DISTINCT FROM NEW.capability_bundle_state_version
)
EXECUTE FUNCTION guard_unknown_capability_bundle_delivery();
