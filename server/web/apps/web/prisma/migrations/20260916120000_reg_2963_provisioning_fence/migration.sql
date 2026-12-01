-- These internal cloud tables are not in the web datastream publication.
-- Durable per-attempt claims prevent purge from releasing Core idempotency keys
-- while another request can still mint. Ambiguous requests remain pending.
ALTER TABLE cloud_workspaces ADD COLUMN core_provisioning_claims UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
