-- Dismissal tombstones are shared_container_* authorization state and are
-- intentionally excluded from datastream_publication with the rest of it.
-- No manual publication or external Datastream change is required.

CREATE TABLE "shared_container_dismissals" (
    "id" SERIAL NOT NULL,
    "container_id" INTEGER NOT NULL,
    "organization_id" INTEGER,
    "audience" "SharedContainerGrantAudience" NOT NULL,
    "recipient_user_id" INTEGER NOT NULL,
    "recipient_email" VARCHAR(256),
    "last_notified_at" TIMESTAMP(3),
    "via_link_id" INTEGER,
    "capabilities" "SharedContainerCapability"[] NOT NULL,
    "grant_external_id" UUID NOT NULL,
    "grant_created_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shared_container_dismissals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shared_container_dismissals_audience_organization_check"
      CHECK (("audience" = 'ORGANIZATION'::"SharedContainerGrantAudience") = ("organization_id" IS NOT NULL)),
    -- Cloud chats are never tombstoned, so a tombstone never carries PROMPT.
    CONSTRAINT "shared_container_dismissals_capabilities_check"
      CHECK ("capabilities" = ARRAY['VIEW']::"SharedContainerCapability"[])
);

CREATE UNIQUE INDEX "shared_container_dismissals_grant_external_id_key"
ON "shared_container_dismissals"("grant_external_id");
CREATE UNIQUE INDEX "shared_container_dismissals_container_id_recipient_user_id_key"
ON "shared_container_dismissals"("container_id", "recipient_user_id");
CREATE INDEX "shared_container_dismissals_recipient_user_id_created_at_idx"
ON "shared_container_dismissals"("recipient_user_id", "created_at");
CREATE INDEX "shared_container_dismissals_via_link_id_idx"
ON "shared_container_dismissals"("via_link_id");

-- The same cascades as shared_container_grants: nothing that revokes a live
-- grant by cascade may leave a restorable tombstone behind.
ALTER TABLE "shared_container_dismissals"
ADD CONSTRAINT "shared_container_dismissals_container_id_fkey"
FOREIGN KEY ("container_id") REFERENCES "shared_containers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_dismissals_container_id_organization_id_fkey"
FOREIGN KEY ("container_id", "organization_id")
REFERENCES "shared_containers"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_dismissals_recipient_user_id_fkey"
FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_dismissals_organization_id_recipient_user_id_fkey"
FOREIGN KEY ("organization_id", "recipient_user_id")
REFERENCES "organization_users"("organization_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "shared_container_dismissals_via_link_id_fkey"
FOREIGN KEY ("via_link_id") REFERENCES "shared_container_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same cross-row rule as "validate_shared_container_grant_audience": a
-- tombstone must stay a snapshot a grant insert would accept.
CREATE FUNCTION "validate_shared_container_dismissal_audience"() RETURNS TRIGGER AS $$
DECLARE
    container_organization_id INTEGER;
BEGIN
    SELECT "organization_id" INTO container_organization_id
    FROM "shared_containers"
    WHERE "id" = NEW."container_id"
    FOR KEY SHARE;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;
    IF container_organization_id IS NULL
       AND NEW."audience" <> 'DIRECT'::"SharedContainerGrantAudience" THEN
        RAISE EXCEPTION USING
            ERRCODE = '23514',
            CONSTRAINT = 'shared_container_personal_direct_dismissals_only',
            MESSAGE = 'Personal shared containers may only have direct dismissals';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_dismissal_audience_invariant"
BEFORE INSERT OR UPDATE OF "container_id", "organization_id", "audience"
ON "shared_container_dismissals"
FOR EACH ROW EXECUTE FUNCTION "validate_shared_container_dismissal_audience"();

-- A live grant always wins over a tombstone. Every grant writer (owner
-- re-share, link claim, pending-invite claim, restore) inserts through this
-- trigger, so a recipient never holds both and a stale snapshot can never be
-- restored over the capabilities of a newer share.
CREATE FUNCTION "shared_container_grant_clear_dismissal_trigger"() RETURNS TRIGGER AS $$
BEGIN
    DELETE FROM "shared_container_dismissals"
    WHERE "container_id" = NEW."container_id"
      AND "recipient_user_id" = NEW."recipient_user_id";
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "shared_container_grant_clear_dismissal"
AFTER INSERT ON "shared_container_grants"
FOR EACH ROW EXECUTE FUNCTION "shared_container_grant_clear_dismissal_trigger"();
