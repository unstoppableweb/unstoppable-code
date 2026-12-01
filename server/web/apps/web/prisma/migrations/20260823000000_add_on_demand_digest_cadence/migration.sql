-- AlterEnum
-- Adds the user-requested digest cadence. Added in its own migration: a new
-- enum value cannot be referenced in the same transaction it is created in.
--
-- Datastream: `digests` is published with an explicit column list that already
-- includes `cadence`. Adding an enum LABEL does not change the column list or
-- the column's Datastream unified type (Postgres enums map to STRING), so no
-- publication migration and no destination schema change are required — only
-- new string values appear in the existing `cadence` column.
ALTER TYPE "DigestCadence" ADD VALUE 'ON_DEMAND';
