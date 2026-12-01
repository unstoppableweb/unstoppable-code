-- The owner's optional name for an external agent connection, shown as
-- "Label (Client name)". `agent_connections` is not in the Datastream
-- publication, so no publication migration is needed.

-- AlterTable
ALTER TABLE "agent_connections" ADD COLUMN "label" VARCHAR(60);
