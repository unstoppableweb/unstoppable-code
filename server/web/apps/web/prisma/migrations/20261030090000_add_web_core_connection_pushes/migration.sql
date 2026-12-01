-- AlterTable
ALTER TABLE "web_core_connections" ADD COLUMN     "last_push_sequence" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "last_sent_push_sequence" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "web_core_connection_pushes" (
    "id" SERIAL NOT NULL,
    "sequence" INTEGER NOT NULL,
    "message" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "connection_id" INTEGER NOT NULL,

    CONSTRAINT "web_core_connection_pushes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_connection_pushes_connection_id_sequence_key" ON "web_core_connection_pushes"("connection_id", "sequence");

-- AddForeignKey
ALTER TABLE "web_core_connection_pushes" ADD CONSTRAINT "web_core_connection_pushes_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "web_core_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

