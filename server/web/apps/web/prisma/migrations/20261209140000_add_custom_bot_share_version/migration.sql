-- CAN-9817: every change to who a Bot is shared with gives it a new share
-- version. An organization's suggested Bot names the version it was approved
-- under and counts only while the Bot is still shared at that version, so a
-- stopped share, a move away and back, or a re-share never brings an old
-- suggestion back. The database keeps the version, so every server, older or
-- rolled back, bumps it; an update cannot set it.
ALTER TABLE "custom_bots" ADD COLUMN "share_version" INTEGER NOT NULL DEFAULT 1;

CREATE FUNCTION bump_custom_bot_share_version() RETURNS trigger AS $$
BEGIN
  IF NEW.owner_type IS DISTINCT FROM OLD.owner_type OR
     NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id OR
     NEW.owner_organization_team_id IS DISTINCT FROM OLD.owner_organization_team_id OR
     NEW.owner_organization_id IS DISTINCT FROM OLD.owner_organization_id THEN
    NEW.share_version := OLD.share_version + 1;
  ELSE
    NEW.share_version := OLD.share_version;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER custom_bot_share_version_bump
BEFORE UPDATE ON custom_bots
FOR EACH ROW EXECUTE FUNCTION bump_custom_bot_share_version();
