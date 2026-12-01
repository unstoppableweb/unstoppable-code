-- Canonical mailbox identity for web signup, sign-in and auth throttle keys.
-- `users.email` keeps the typed address; `canonical_email` only selects which
-- stored row an address belongs to. A trigger derives it so every writer
-- (Better Auth, guest mint, service accounts, billing provisioner, seeds,
-- admin edits) is covered by one implementation.
--
-- Datastream: `public.users` is whole-table published, so the column
-- replicates without a publication migration. Infrastructure assessment is not
-- yet confirmed; treat it as unavailable through Datastream until confirmed.
--
-- Existing rows stay NULL here. The batched backfill is the separate manual
-- migration `manual-migrations/20261106_backfill_users_canonical_email`, and
-- must finish before code that matches on this column is deployed.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "canonical_email" VARCHAR(256);

-- Twin of `canonicalizeEmail` in `apps/web/src/lib/email-canonical.ts`; both
-- must change together. Stored emails are always valid, so an invalid shape
-- (where the TypeScript twin returns null) returns the normalized input.
CREATE FUNCTION users_canonical_email(address text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  -- ASCII whitespace; Postgres has no `\v` escape, so vertical tab is `\x0B`.
  normalized text := lower(btrim(address, E' \t\n\r\f\x0B'));
  local_part text;
  domain_part text;
  mailbox text;
BEGIN
  IF length(normalized) = 0 OR length(normalized) > 256
     OR position('@' IN normalized) <= 1
     OR normalized LIKE '%@%@%'
     OR right(normalized, 1) = '@' THEN
    RETURN normalized;
  END IF;
  local_part := split_part(normalized, '@', 1);
  domain_part := split_part(normalized, '@', 2);
  IF domain_part IN (
    'guest.canopy.invalid',
    'service-accounts.invalid',
    'users.noreply.github.com',
    'privaterelay.appleid.com'
  ) THEN
    RETURN normalized;
  END IF;
  -- `+tag@x.com` keeps its full local part rather than collapsing to `@x.com`.
  mailbox := split_part(local_part, '+', 1);
  IF mailbox = '' THEN
    mailbox := local_part;
  END IF;
  IF domain_part IN ('gmail.com', 'googlemail.com') THEN
    RETURN coalesce(nullif(replace(mailbox, '.', ''), ''), mailbox) || '@gmail.com';
  END IF;
  RETURN mailbox || '@' || domain_part;
END;
$$;

CREATE FUNCTION users_canonical_email_biu() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.canonical_email := users_canonical_email(NEW.email);
  RETURN NEW;
END;
$$;

-- `UPDATE OF email` fires only when the statement sets the column, so the
-- manual backfill (which sets only `canonical_email`) does not re-enter it.
CREATE TRIGGER users_canonical_email_biu BEFORE INSERT OR UPDATE OF email ON "users"
  FOR EACH ROW EXECUTE FUNCTION users_canonical_email_biu();

-- CreateIndex
CREATE INDEX "users_canonical_email_idx" ON "users"("canonical_email");
