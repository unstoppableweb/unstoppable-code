CREATE TYPE "MemoryEntityType" AS ENUM ('SERVICE', 'CODE', 'TOOL');

CREATE TABLE memory_entities (
    id UUID PRIMARY KEY,
    organization_id INT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    canonical_name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    entity_type "MemoryEntityType" NOT NULL,
    aliases TEXT[] NOT NULL DEFAULT '{}',
    embedding vector(1536),
    embedding_model TEXT NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP(3) NOT NULL,
    CONSTRAINT memory_entities_org_name_key UNIQUE (organization_id, normalized_name)
);

CREATE INDEX memory_entities_name_trgm
    ON memory_entities USING gin (normalized_name gin_trgm_ops);
CREATE INDEX memory_entities_aliases
    ON memory_entities USING gin (aliases);
CREATE INDEX memory_entities_embedding_hnsw
    ON memory_entities USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

CREATE TABLE memory_fact_entities (
    fact_id UUID NOT NULL REFERENCES memory_facts(id) ON DELETE CASCADE,
    entity_id UUID NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (fact_id, entity_id)
);

CREATE INDEX memory_fact_entities_entity
    ON memory_fact_entities(entity_id);
