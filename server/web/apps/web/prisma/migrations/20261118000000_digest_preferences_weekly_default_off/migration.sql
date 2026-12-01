-- Work Digests are opt-in: a new digest_preferences row (for example one an
-- unsubscribe link creates) must not turn weekly digests on. Existing rows keep
-- their stored value.
ALTER TABLE "digest_preferences" ALTER COLUMN "weekly" SET DEFAULT false;
