-- CAN-8079: multi-page site artifacts. The only statement here: PostgreSQL
-- can't use a new enum value inside the transaction that adds it.
ALTER TYPE "SharedArtifactKind" ADD VALUE 'SITE';
