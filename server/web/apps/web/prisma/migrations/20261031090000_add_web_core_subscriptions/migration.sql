-- CreateTable
CREATE TABLE "web_core_subscriptions" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL,
    "method" VARCHAR(256) NOT NULL,
    "params" JSONB NOT NULL,
    "resume_epoch" VARCHAR(512) NOT NULL,
    "resume_sequence" BIGINT NOT NULL,
    "max_in_flight" INTEGER NOT NULL,
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connection_id" INTEGER NOT NULL,

    CONSTRAINT "web_core_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_subscriptions_external_id_key" ON "web_core_subscriptions"("external_id");

-- CreateIndex
CREATE INDEX "web_core_subscriptions_connection_id_idx" ON "web_core_subscriptions"("connection_id");

-- AddForeignKey
ALTER TABLE "web_core_subscriptions" ADD CONSTRAINT "web_core_subscriptions_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "web_core_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
