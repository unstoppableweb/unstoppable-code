-- CAN-6195: the durable cloud terminals a browser session starts through the
-- web core (`src/lib/web-core/terminals.ts`), so signing that session out
-- ends them even when no page has them loaded. Deleting a session sets
-- `session_id` null; the follow-up sweep (CAN-6549) ends those. Additive: a
-- new table with no existing rows.
--
-- PUBLICATION REVIEW: `web_core_terminals` is operational state and is not
-- a member of `datastream_publication`, so no manual-migrations change is
-- required.

-- CreateTable
CREATE TABLE "web_core_terminals" (
    "id" SERIAL NOT NULL,
    "terminal_id" TEXT NOT NULL,
    "chat_id" TEXT NOT NULL,
    "core_agent_session_id" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "session_id" INTEGER,

    CONSTRAINT "web_core_terminals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_terminals_terminal_id_key" ON "web_core_terminals"("terminal_id");

-- CreateIndex
CREATE INDEX "web_core_terminals_session_id_idx" ON "web_core_terminals"("session_id");

-- AddForeignKey
ALTER TABLE "web_core_terminals" ADD CONSTRAINT "web_core_terminals_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
