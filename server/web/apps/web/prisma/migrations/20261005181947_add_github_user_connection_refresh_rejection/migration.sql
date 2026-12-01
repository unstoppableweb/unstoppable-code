-- Two-observation confirmation of a rejected GitHub refresh for "GitHub for
-- cloud" (REG-3020). Adds two nullable columns to the unpublished
-- `github_user_connections` table: the non-secret identity of the Better Auth
-- account row GitHub rejected (`<row id>:<updatedAt ISO>`, never token material
-- or a token hash) and when it was first observed. The table stays outside
-- datastream_publication and external Datastream configuration, so no manual
-- publication migration is required.

-- AlterTable
ALTER TABLE "github_user_connections" ADD COLUMN     "refresh_rejected_at" TIMESTAMP(3),
ADD COLUMN     "refresh_rejected_credential_version" VARCHAR(128);
