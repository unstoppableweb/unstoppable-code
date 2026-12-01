-- CAN-6549 part 2: a browser session's sign-out, kept past its session row
-- and its web core connection, so a cloud terminal create still in flight
-- when the session signed out is refused as it records (its shell killed)
-- rather than run until the next sweep. Stamped by the database's clock
-- (the app writes clock_timestamp() read under the session's lock, so no
-- column default) and pruned by the web core sweep a day later. No foreign
-- key: the session row is deleted right after. Additive: a new table with no
-- existing rows.
--
-- PUBLICATION REVIEW: `web_core_terminal_sign_outs` is operational state and
-- is not a member of `datastream_publication`, so no manual-migrations change
-- is required.

-- CreateTable
CREATE TABLE "web_core_terminal_sign_outs" (
    "id" SERIAL NOT NULL,
    "session_id" INTEGER NOT NULL,
    "signed_out_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "web_core_terminal_sign_outs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "web_core_terminal_sign_outs_session_id_key" ON "web_core_terminal_sign_outs"("session_id");
