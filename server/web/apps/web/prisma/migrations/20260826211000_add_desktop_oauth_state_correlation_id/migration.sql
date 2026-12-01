-- Store only the bounded SHA-256 correlation prefix used to join authorize and
-- token diagnostics. Raw OAuth state remains transient and is never persisted.
--
-- Datastream review: public.desktop_oauth_codes uses an explicit column list in
-- the init publication migration. state_correlation_id is operational diagnostic
-- metadata and is intentionally excluded from that list, so no publication
-- migration or infrastructure Datastream column change is required.

ALTER TABLE "desktop_oauth_codes"
ADD COLUMN "state_correlation_id" VARCHAR(16);
