-- CAN-6659: whether a desktop can serve each of its reach-back servers now,
-- as that desktop last reported it over the web core connection named here.
-- A report counts only while that connection is live, so ending it (SET NULL)
-- leaves the server unavailable. serving_report_watermark is the highest
-- connection id that ever wrote it, kept as a plain integer so ending that
-- connection never lets a superseded one write again. Operational state on
-- an unpublished table.

-- AlterTable
ALTER TABLE "mcp_connections" ADD COLUMN     "serving_cause" VARCHAR(32),
ADD COLUMN     "serving_connection_id" INTEGER,
ADD COLUMN     "serving_message" VARCHAR(300),
ADD COLUMN     "serving_report_watermark" INTEGER,
ADD COLUMN     "serving_reported_at" TIMESTAMP(3),
ADD COLUMN     "serving_state" VARCHAR(16);

-- CreateIndex
CREATE INDEX "mcp_connections_serving_connection_id_idx" ON "mcp_connections"("serving_connection_id");

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_serving_connection_id_fkey" FOREIGN KEY ("serving_connection_id") REFERENCES "web_core_connections"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Hand-written: Prisma cannot express these.

-- Only a DESKTOP connection has a serving state, and a reported one names
-- both its state and when it was reported.
ALTER TABLE "mcp_connections"
  ADD CONSTRAINT "mcp_connections_serving_state_values"
  CHECK ("serving_state" IS NULL OR "serving_state" IN ('ready', 'unreachable')),
  ADD CONSTRAINT "mcp_connections_serving_state_desktop_only"
  CHECK ("serving_state" IS NULL OR "kind" = 'DESKTOP'),
  ADD CONSTRAINT "mcp_connections_serving_state_reported_at"
  CHECK (("serving_state" IS NULL) = ("serving_reported_at" IS NULL));
