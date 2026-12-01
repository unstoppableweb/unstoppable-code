-- CreateIndex
-- The seat-proration accounting counts an org's ACTIVE, non-expired invites on
-- every add-member quote and charge. `user_invites` previously had no index
-- leading with `organization_id`, so those reads sequential-scanned the table.
--
-- Datastream: an added index changes no published column, so the
-- `datastream_publication` column list and the destination schema are unaffected.
CREATE INDEX "user_invites_organization_id_status_idx" ON "user_invites"("organization_id", "status");
