-- Listing metadata only; deliberately excluded from installation content hashes.
ALTER TABLE "curated_plugins" ADD COLUMN "try_now_prompt" VARCHAR(2000);
ALTER TABLE "curated_mcp_servers" ADD COLUMN "try_now_prompt" VARCHAR(2000);
ALTER TABLE "marketplace_plugins" ADD COLUMN "try_now_prompt" VARCHAR(2000);
