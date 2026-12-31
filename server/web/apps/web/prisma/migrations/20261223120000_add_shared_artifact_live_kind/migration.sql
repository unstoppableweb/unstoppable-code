-- CAN-10935: live artifacts. The only statement here: PostgreSQL can't use a
-- new enum value inside the transaction that adds it, and the next migration's
-- CHECK uses it.
ALTER TYPE "SharedArtifactKind" ADD VALUE 'LIVE';
