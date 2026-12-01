-- Pre-authentication client-resolution budget for the hosted MCP OAuth server
-- (threat review T2). Operational state only: digests, counts, statuses and
-- times; never URLs, addresses, fetched content or credentials. Unpublished.

-- CreateTable
CREATE TABLE "oauth_client_resolution_events" (
    "id" BIGSERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope" CHAR(64) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_client_resolution_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "oauth_client_resolution_events_scope_check" CHECK ("scope" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "oauth_client_resolution_events_kind_check" CHECK ("kind" IN ('request', 'outbound', 'attempt', 'failure'))
);

-- CreateTable
CREATE TABLE "oauth_client_resolution_leases" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope" CHAR(64) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "holder" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_client_resolution_leases_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "oauth_client_resolution_leases_scope_check" CHECK ("scope" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "oauth_client_resolution_leases_kind_check" CHECK ("kind" IN ('url', 'inflight', 'probe'))
);

-- CreateTable
CREATE TABLE "oauth_client_resolution_failures" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "scope" CHAR(64) NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "category" VARCHAR(16),
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "backoff_seconds" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3),
    "open_until" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oauth_client_resolution_failures_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "oauth_client_resolution_failures_scope_check" CHECK ("scope" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "oauth_client_resolution_failures_kind_check" CHECK ("kind" IN ('url', 'origin', 'global')),
    CONSTRAINT "oauth_client_resolution_failures_category_check" CHECK ("category" IS NULL OR "category" IN ('dns', 'address', 'connect', 'status', 'size', 'timeout', 'format', 'validation')),
    CONSTRAINT "oauth_client_resolution_failures_counts_check" CHECK ("consecutive_failures" >= 0 AND "backoff_seconds" BETWEEN 0 AND 600)
);

-- CreateIndex
CREATE UNIQUE INDEX "oauth_client_resolution_events_external_id_key" ON "oauth_client_resolution_events"("external_id");

-- CreateIndex
CREATE INDEX "oauth_client_resolution_events_scope_idx" ON "oauth_client_resolution_events"("scope", "kind", "created_at");

-- CreateIndex
CREATE INDEX "oauth_client_resolution_events_created_idx" ON "oauth_client_resolution_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_client_resolution_leases_external_id_key" ON "oauth_client_resolution_leases"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_client_resolution_leases_holder_key" ON "oauth_client_resolution_leases"("holder");

-- CreateIndex
CREATE INDEX "oauth_client_resolution_leases_scope_idx" ON "oauth_client_resolution_leases"("scope", "expires_at");

-- CreateIndex
CREATE INDEX "oauth_client_resolution_leases_expiry_idx" ON "oauth_client_resolution_leases"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_client_resolution_failures_external_id_key" ON "oauth_client_resolution_failures"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "oauth_client_resolution_failures_scope_key" ON "oauth_client_resolution_failures"("scope");

-- CreateIndex
CREATE INDEX "oauth_client_resolution_failures_kind_used_idx" ON "oauth_client_resolution_failures"("kind", "last_used_at");
