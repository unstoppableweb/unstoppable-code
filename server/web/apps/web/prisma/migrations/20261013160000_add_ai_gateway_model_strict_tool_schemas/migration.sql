-- Operator-owned, server-only routing metadata: the hosted LLM proxy rewrites
-- tool schemas into strict form for flagged gateway routes. Catalog syncs never
-- write it. ai_gateway_models is excluded from datastream_publication, so no
-- manual publication or Datastream change is needed.
ALTER TABLE "ai_gateway_models"
ADD COLUMN "strict_tool_schemas" BOOLEAN NOT NULL DEFAULT false;
