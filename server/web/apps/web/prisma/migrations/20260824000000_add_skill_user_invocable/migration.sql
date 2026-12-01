-- Persist the SKILL.md frontmatter `user-invocable` flag on both skill stores
-- (REG-2832) so the cloud slash-invocation inventory reads a boolean column
-- instead of re-fetching and re-parsing every catalog skill's raw document per
-- request.
--
-- The columns are intentionally NULLABLE: NULL marks rows that predate the
-- column and is read as "invocable" (the frontmatter default for an absent
-- flag). Deriving the true value requires parsing YAML frontmatter, which SQL
-- cannot do robustly, so existing rows are stamped by the one-shot operator
-- script `apps/web/scripts/backfill-skill-user-invocable.ts`
-- (`npm run backfill:skill-user-invocable` in apps/web). All write paths set
-- the flag going forward.
--
-- PUBLICATION REVIEW (per CLAUDE.md /
-- docs/web-datastream-publication-changes.md): both `custom_skills` and
-- `curated_skills` are whole-table members of `datastream_publication` (no
-- explicit column list), so the new columns are picked up automatically and no
-- manual publication migration is needed.

-- AlterTable
ALTER TABLE "custom_skills" ADD COLUMN "user_invocable" BOOLEAN;

-- AlterTable
ALTER TABLE "curated_skills" ADD COLUMN "user_invocable" BOOLEAN;
