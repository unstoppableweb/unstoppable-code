-- Tasks writes store results and progress up to the 64 KiB tool result limit.
-- The check allows twice that for jsonb::text expansion.
ALTER TABLE "agent_cloud_write_receipts"
  DROP CONSTRAINT "agent_cloud_write_receipts_result_json_size_check",
  ADD CONSTRAINT "agent_cloud_write_receipts_result_json_size_check" CHECK ("result_json" IS NULL OR octet_length("result_json"::text) <= 131072);
