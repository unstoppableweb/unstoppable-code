-- shared_container_artifacts and shared_container_staged_artifacts remain intentionally excluded from datastream_publication.
-- Adding wrapped-key
-- columns and removing the staged CRC32C declaration therefore requires no
-- manual publication migration or external Datastream configuration change.

-- No plaintext publisher has shipped and publication remains disabled. Rows
-- created by pre-release tests or operator probes cannot be grandfathered:
-- neither artifact table has a wrapped key, and the backend never received the
-- plaintext needed to encrypt those objects. Serialize the cleanup against all
-- shared-container writers and the deletion worker, then remove the owning
-- containers. Existing cascades remove grants, revisions, staging sessions,
-- and artifact rows; the artifact-delete triggers preserve every known object
-- key in shared_container_object_deletions for the normal grace-period GC.
LOCK TABLE
    "shared_containers",
    "shared_container_grants",
    "shared_container_revisions",
    "shared_container_revision_retirements",
    "shared_container_artifacts",
    "shared_container_staging_sessions",
    "shared_container_staged_artifacts",
    "shared_container_object_deletions"
IN ACCESS EXCLUSIVE MODE;

DELETE FROM "shared_containers";

ALTER TABLE "shared_container_artifacts"
ADD COLUMN "encrypted_data_key" TEXT NOT NULL,
ADD COLUMN "encryption_key_version" VARCHAR(32) NOT NULL;

ALTER TABLE "shared_container_staged_artifacts"
ADD COLUMN "encrypted_data_key" TEXT NOT NULL,
ADD COLUMN "encryption_key_version" VARCHAR(32) NOT NULL;

ALTER TABLE "shared_container_staged_artifacts" DROP COLUMN "crc32c";
