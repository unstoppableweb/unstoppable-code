-- CAN-10935: validate the CHECKs 20261223120100 added NOT VALID, in their own
-- transaction, so the scan holds only SHARE UPDATE EXCLUSIVE and reads and
-- writes on the tables carry on. No row is LIVE yet, so both pass.
ALTER TABLE "shared_artifacts" VALIDATE CONSTRAINT "shared_artifacts_live_no_content_check";
ALTER TABLE "shared_artifact_uploads" VALIDATE CONSTRAINT "shared_artifact_uploads_static_kind_check";
