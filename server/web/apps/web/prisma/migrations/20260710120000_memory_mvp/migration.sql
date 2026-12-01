CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "MemoryEvidenceType" AS ENUM ('OBSERVED', 'ASSERTED', 'INFERRED');

-- CreateEnum
CREATE TYPE "MemoryIngestJobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED', 'DEAD');

-- CreateTable
CREATE TABLE "memory_facts" (
    "id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "fact_text" TEXT NOT NULL,
    "evidence_type" "MemoryEvidenceType" NOT NULL,
    "evidence_quote" TEXT,
    "embedding" vector(1536),
    "embedding_model" TEXT NOT NULL,
    "valid_at" TIMESTAMP(3),
    "invalid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expired_at" TIMESTAMP(3),
    "invalidated_by_id" UUID,
    "content_hash" TEXT NOT NULL,

    CONSTRAINT "memory_facts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_fact_sources" (
    "id" UUID NOT NULL,
    "fact_id" UUID NOT NULL,
    "transcript_turn_id" INTEGER,
    "actor_user_id" INTEGER,
    "reference_time" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memory_fact_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_ingest_jobs" (
    "id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "worktree_id" INTEGER NOT NULL,
    "episode_discriminator" TEXT NOT NULL,
    "status" "MemoryIngestJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "not_before" TIMESTAMP(3) NOT NULL,
    "locked_by" TEXT,
    "locked_at" TIMESTAMP(3),
    "last_heartbeat_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "memory_ingest_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_search_logs" (
    "id" UUID NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "user_id" INTEGER NOT NULL,
    "query_text_encrypted" TEXT NOT NULL,
    "query_key_version" INTEGER NOT NULL,
    "query_hash" TEXT NOT NULL,
    "embedder_id" TEXT NOT NULL,
    "reranker_id" TEXT,
    "top_scores" JSONB NOT NULL,
    "injected_fact_ids" UUID[],
    "gate_passed" BOOLEAN NOT NULL,
    "truncated" BOOLEAN NOT NULL DEFAULT false,
    "latency_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_search_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memory_config" (
    "id" INTEGER NOT NULL,
    "embedder_id" TEXT NOT NULL DEFAULT 'openai/text-embedding-3-small',
    "ef_search" INTEGER NOT NULL DEFAULT 80,
    "reranker_id" TEXT NOT NULL DEFAULT 'voyage/rerank-2.5',
    "tau_rerank" DOUBLE PRECISION,
    "tau_cosine" DOUBLE PRECISION,
    "triage_model" TEXT NOT NULL DEFAULT 'google/gemini-2.5-flash',
    "distill_model" TEXT NOT NULL DEFAULT 'google/gemini-2.5-flash',
    "judge_model" TEXT NOT NULL DEFAULT 'google/gemini-2.5-flash',
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memory_config_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "memory_facts_organization_id_expired_at_invalid_at_idx" ON "memory_facts"("organization_id", "expired_at", "invalid_at");

-- CreateIndex
CREATE UNIQUE INDEX "memory_facts_organization_id_content_hash_key" ON "memory_facts"("organization_id", "content_hash");

-- CreateIndex
CREATE INDEX "memory_fact_sources_transcript_turn_id_idx" ON "memory_fact_sources"("transcript_turn_id");

-- CreateIndex
CREATE INDEX "memory_fact_sources_actor_user_id_idx" ON "memory_fact_sources"("actor_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memory_fact_sources_fact_id_transcript_turn_id_key" ON "memory_fact_sources"("fact_id", "transcript_turn_id");

-- CreateIndex
CREATE INDEX "memory_ingest_jobs_status_not_before_idx" ON "memory_ingest_jobs"("status", "not_before");

-- CreateIndex
CREATE UNIQUE INDEX "memory_ingest_jobs_organization_id_worktree_id_episode_disc_key" ON "memory_ingest_jobs"("organization_id", "worktree_id", "episode_discriminator");

-- CreateIndex
CREATE INDEX "memory_ingest_jobs_worktree_id_idx" ON "memory_ingest_jobs"("worktree_id");

-- CreateIndex
CREATE INDEX "memory_search_logs_organization_id_created_at_idx" ON "memory_search_logs"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "memory_search_logs_user_id_idx" ON "memory_search_logs"("user_id");

-- AddForeignKey
ALTER TABLE "memory_facts" ADD CONSTRAINT "memory_facts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_fact_sources" ADD CONSTRAINT "memory_fact_sources_fact_id_fkey" FOREIGN KEY ("fact_id") REFERENCES "memory_facts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_fact_sources" ADD CONSTRAINT "memory_fact_sources_transcript_turn_id_fkey" FOREIGN KEY ("transcript_turn_id") REFERENCES "transcript_turns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_fact_sources" ADD CONSTRAINT "memory_fact_sources_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_ingest_jobs" ADD CONSTRAINT "memory_ingest_jobs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_ingest_jobs" ADD CONSTRAINT "memory_ingest_jobs_worktree_id_fkey" FOREIGN KEY ("worktree_id") REFERENCES "worktrees"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_search_logs" ADD CONSTRAINT "memory_search_logs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memory_search_logs" ADD CONSTRAINT "memory_search_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE memory_facts ADD COLUMN fact_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', fact_text)) STORED;

CREATE INDEX memory_facts_embedding_hnsw ON memory_facts
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX memory_facts_tsv_gin ON memory_facts USING gin (fact_tsv);
CREATE INDEX memory_facts_trgm_gin ON memory_facts USING gin (fact_text gin_trgm_ops);

-- Seed only the global config row (id 0). Per-org calibration rows are
-- provisioned by an environment-scoped ops/seed step against each
-- environment's real org id, rather than baking a specific org id into DDL
-- that runs identically everywhere. Missing per-org rows fall back to the
-- global row in getMemoryConfig, so no org-specific row is required here.
INSERT INTO memory_config (id) VALUES (0);
