-- CAN-6297 (cloud delegation): a delegated child's session token records the
-- root Core session of its tree, one member row per child keeps that binding
-- after token cleanup, and one budget row per tree holds the root session's
-- ceiling and the whole tree's spend. All are operational billing state.
-- `user_api_keys` is published with an explicit column list that this column
-- stays out of, and the new tables are not published to Datastream.

ALTER TABLE "user_api_keys" ADD COLUMN "delegation_root_core_session_id" VARCHAR(256);

CREATE TABLE "cloud_delegation_tree_budgets" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "root_core_session_id" VARCHAR(256) NOT NULL,
    "ceiling_credits" DECIMAL(12,6) NOT NULL,
    "spent_credits" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_delegation_tree_budgets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_delegation_tree_budgets_user_id_root_core_session_id_key" ON "cloud_delegation_tree_budgets"("user_id", "root_core_session_id");

ALTER TABLE "cloud_delegation_tree_budgets" ADD CONSTRAINT "cloud_delegation_tree_budgets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "cloud_delegation_tree_members" (
    "id" SERIAL NOT NULL,
    "user_id" INTEGER NOT NULL,
    "core_session_id" VARCHAR(256) NOT NULL,
    "root_core_session_id" VARCHAR(256) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cloud_delegation_tree_members_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "cloud_delegation_tree_members_core_session_id_key" ON "cloud_delegation_tree_members"("core_session_id");

CREATE INDEX "cloud_delegation_tree_members_user_id_idx" ON "cloud_delegation_tree_members"("user_id");

ALTER TABLE "cloud_delegation_tree_members" ADD CONSTRAINT "cloud_delegation_tree_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
