-- Live share audiences (CAN-10986). An owner may open a live share to its
-- organization or one of that organization's teams. Each member who reaches
-- the share gets their own grant, marked via_audience, so the relay token,
-- the revocation trigger and the owner's host list apply unchanged.
--
-- Rollback: a code revert stops writing both. Deleting the audience rows
-- and the via_audience grants (each revoked by the existing trigger) takes
-- every audience person off their shares; the columns and table can then be
-- dropped.

CREATE TYPE "LiveShareAudienceScope" AS ENUM ('ORGANIZATION', 'TEAM');

ALTER TABLE "shared_container_grants"
ADD COLUMN "team_id" INTEGER,
ADD COLUMN "via_audience" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "shared_container_grants_team_id_recipient_user_id_idx"
ON "shared_container_grants"("team_id", "recipient_user_id");

-- A team grant names one of the share's organization's teams, and its
-- holder's membership of it: leaving the team, or the team's deletion,
-- deletes the grant, and the AFTER DELETE trigger lists it for the relay.
-- Added NOT VALID and validated after, like the checks below, so the table
-- isn't scanned under the lock that adding them takes.
ALTER TABLE "shared_container_grants"
ADD CONSTRAINT "shared_container_grants_team_id_organization_id_fkey"
FOREIGN KEY ("team_id", "organization_id")
REFERENCES "organization_teams"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID,
ADD CONSTRAINT "shared_container_grants_team_id_recipient_user_id_fkey"
FOREIGN KEY ("team_id", "recipient_user_id")
REFERENCES "organization_team_users"("organization_team_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;

ALTER TABLE "shared_container_grants" VALIDATE CONSTRAINT "shared_container_grants_team_id_organization_id_fkey";
ALTER TABLE "shared_container_grants" VALIDATE CONSTRAINT "shared_container_grants_team_id_recipient_user_id_fkey";

-- TEAM grants carry the share's organization too, so leaving the
-- organization deletes them through the membership foreign key. Added NOT
-- VALID and validated below, so the table isn't scanned under an exclusive
-- lock. The replaced check is in force until the new one is added.
ALTER TABLE "shared_container_grants"
DROP CONSTRAINT "shared_container_grants_audience_organization_check",
ADD CONSTRAINT "shared_container_grants_audience_organization_check"
CHECK (
    ("audience" IN ('ORGANIZATION'::"SharedContainerGrantAudience", 'TEAM'::"SharedContainerGrantAudience"))
    = ("organization_id" IS NOT NULL)
) NOT VALID,
ADD CONSTRAINT "shared_container_grants_team_check"
CHECK (("audience" = 'TEAM'::"SharedContainerGrantAudience") = ("team_id" IS NOT NULL)) NOT VALID,
-- Only an audience reaches a share as a team; an audience grant is an
-- organization or team one.
ADD CONSTRAINT "shared_container_grants_via_audience_check"
CHECK (
    ("audience" <> 'TEAM'::"SharedContainerGrantAudience" OR "via_audience")
    AND (NOT "via_audience" OR "audience" IN ('ORGANIZATION'::"SharedContainerGrantAudience", 'TEAM'::"SharedContainerGrantAudience"))
) NOT VALID;

ALTER TABLE "shared_container_grants" VALIDATE CONSTRAINT "shared_container_grants_audience_organization_check";
ALTER TABLE "shared_container_grants" VALIDATE CONSTRAINT "shared_container_grants_team_check";
ALTER TABLE "shared_container_grants" VALIDATE CONSTRAINT "shared_container_grants_via_audience_check";

CREATE TABLE "live_share_audiences" (
    "id" SERIAL NOT NULL,
    "container_id" INTEGER NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "scope" "LiveShareAudienceScope" NOT NULL,
    "team_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "live_share_audiences_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "live_share_audiences_team_check"
        CHECK (("scope" = 'TEAM'::"LiveShareAudienceScope") = ("team_id" IS NOT NULL))
);

CREATE UNIQUE INDEX "live_share_audiences_container_id_key" ON "live_share_audiences"("container_id");
CREATE INDEX "live_share_audiences_organization_id_idx" ON "live_share_audiences"("organization_id");
CREATE INDEX "live_share_audiences_team_id_idx" ON "live_share_audiences"("team_id");

-- Bound to the share's own organization, and a team to (team, organization),
-- so an audience can never name another organization or its team. A
-- personal share has no organization_id, so it can never hold one.
ALTER TABLE "live_share_audiences"
ADD CONSTRAINT "live_share_audiences_container_id_organization_id_fkey"
FOREIGN KEY ("container_id", "organization_id")
REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "live_share_audiences_team_id_organization_id_fkey"
FOREIGN KEY ("team_id", "organization_id")
REFERENCES "organization_teams"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Audiences, and the grants they give, are for live shares only. A
-- cross-row type check can't be a CHECK; the parent row lock serializes it
-- against a concurrent change of the container.
CREATE FUNCTION "validate_live_share_audience_container"() RETURNS TRIGGER AS $$
BEGIN
    PERFORM 1
    FROM "shared_containers"
    WHERE "id" = NEW."container_id"
      AND "container_type" IN ('LIVE_WORKTREE'::"SharedContainerType", 'LIVE_COWORK_ENTRY'::"SharedContainerType")
    FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'live_share_audience_live_container',
            MESSAGE = 'live_share_audience_live_container: Audiences apply to live shares only';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "live_share_audience_live_container"
BEFORE INSERT OR UPDATE OF "container_id"
ON "live_share_audiences"
FOR EACH ROW EXECUTE FUNCTION "validate_live_share_audience_container"();

CREATE TRIGGER "shared_container_grant_via_audience_live_container"
BEFORE INSERT OR UPDATE OF "container_id", "audience", "via_audience"
ON "shared_container_grants"
FOR EACH ROW
WHEN (NEW."via_audience" OR NEW."audience" = 'TEAM'::"SharedContainerGrantAudience")
EXECUTE FUNCTION "validate_live_share_audience_container"();
