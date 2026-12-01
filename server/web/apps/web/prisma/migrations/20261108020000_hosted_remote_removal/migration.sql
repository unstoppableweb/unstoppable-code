-- Additive operational state; deliberately excluded from datastream_publication.
ALTER TABLE "agent_remote_identities"
  ADD COLUMN "hosted_removal_requested_at" TIMESTAMPTZ(3),
  ADD COLUMN "hosted_device_name" VARCHAR(120),
  ADD COLUMN "hosted_host_public_key" VARCHAR(43);

CREATE INDEX "agent_remote_identities_user_relay_device_idx"
  ON "agent_remote_identities"("user_id", "relay_device_id");
