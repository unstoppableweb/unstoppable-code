-- Store product brands once and relate curated MCP servers through a join table.
-- Brand keys and names mirror brands/*/brand.json; numeric IDs remain
-- internal database keys.

CREATE TABLE "brands" (
    "id" SERIAL NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(96) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brands_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brands_key_key" ON "brands"("key");

-- Preserve any pre-existing nonstandard brand IDs before replacing the flat
-- curated_mcp_servers.brand column.
INSERT INTO "brands" ("key", "name")
SELECT DISTINCT "brand", "brand"
FROM "curated_mcp_servers"
ON CONFLICT ("key") DO NOTHING;

-- Reference values from brands/canopy/brand.json and
-- brands/unstoppable-code/brand.json.
INSERT INTO "brands" ("key", "name")
VALUES
    ('canopy', 'Canopy'),
    ('unstoppable-code', 'Unstoppable Code')
ON CONFLICT ("key") DO UPDATE SET
    "name" = EXCLUDED."name",
    "updated_at" = CURRENT_TIMESTAMP;

CREATE TABLE "curated_mcp_server_brands" (
    "id" SERIAL NOT NULL,
    "curated_mcp_server_id" INTEGER NOT NULL,
    "brand_id" INTEGER NOT NULL,
    "active" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "curated_mcp_server_brands_pkey"
        PRIMARY KEY ("id"),
    CONSTRAINT "curated_mcp_server_brands_curated_mcp_server_id_fkey"
        FOREIGN KEY ("curated_mcp_server_id")
        REFERENCES "curated_mcp_servers"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "curated_mcp_server_brands_brand_id_fkey"
        FOREIGN KEY ("brand_id")
        REFERENCES "brands"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "curated_mcp_server_brands_curated_mcp_server_id_brand_id_key"
    ON "curated_mcp_server_brands"("curated_mcp_server_id", "brand_id");

CREATE INDEX "curated_mcp_server_brands_brand_id_idx"
    ON "curated_mcp_server_brands"("brand_id");

INSERT INTO "curated_mcp_server_brands" (
    "curated_mcp_server_id",
    "brand_id",
    "active"
)
SELECT server."id", brand."id", server."active"
FROM "curated_mcp_servers" AS server
JOIN "brands" AS brand ON brand."key" = server."brand"
ON CONFLICT DO NOTHING;

-- Collapse source-identical rows that were previously duplicated per brand,
-- moving every brand link to the lowest-ID canonical row first.
WITH duplicate_map AS (
    SELECT
        "id" AS "duplicate_id",
        MIN("id") OVER (PARTITION BY "source", "source_id") AS "canonical_id"
    FROM "curated_mcp_servers"
    WHERE "source" IS NOT NULL AND "source_id" IS NOT NULL
), moved_links AS (
    INSERT INTO "curated_mcp_server_brands" (
        "curated_mcp_server_id",
        "brand_id",
        "active"
    )
    SELECT map."canonical_id", link."brand_id", link."active"
    FROM duplicate_map AS map
    JOIN "curated_mcp_server_brands" AS link
      ON link."curated_mcp_server_id" = map."duplicate_id"
    WHERE map."duplicate_id" <> map."canonical_id"
    ON CONFLICT DO NOTHING
)
DELETE FROM "curated_mcp_servers" AS server
USING duplicate_map AS map
WHERE server."id" = map."duplicate_id"
  AND map."duplicate_id" <> map."canonical_id";

-- A catalog key is now global rather than brand-scoped. Collapse any remaining
-- duplicate keys and retain all of their brand links.
WITH duplicate_map AS (
    SELECT
        "id" AS "duplicate_id",
        MIN("id") OVER (PARTITION BY "key") AS "canonical_id"
    FROM "curated_mcp_servers"
), moved_links AS (
    INSERT INTO "curated_mcp_server_brands" (
        "curated_mcp_server_id",
        "brand_id",
        "active"
    )
    SELECT map."canonical_id", link."brand_id", link."active"
    FROM duplicate_map AS map
    JOIN "curated_mcp_server_brands" AS link
      ON link."curated_mcp_server_id" = map."duplicate_id"
    WHERE map."duplicate_id" <> map."canonical_id"
    ON CONFLICT DO NOTHING
)
DELETE FROM "curated_mcp_servers" AS server
USING duplicate_map AS map
WHERE server."id" = map."duplicate_id"
  AND map."duplicate_id" <> map."canonical_id";

DROP INDEX IF EXISTS "curated_mcp_servers_brand_key_key";
DROP INDEX IF EXISTS "curated_mcp_servers_brand_source_source_id_key";

ALTER TABLE "curated_mcp_servers" DROP COLUMN "brand";

CREATE UNIQUE INDEX "curated_mcp_servers_key_key"
    ON "curated_mcp_servers"("key");
CREATE UNIQUE INDEX "curated_mcp_servers_source_source_id_key"
    ON "curated_mcp_servers"("source", "source_id");
