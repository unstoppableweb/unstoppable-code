-- CreateEnum
CREATE TYPE "SharedPlanCommentThreadStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateEnum
CREATE TYPE "SharedPlanCommentAnchorState" AS ENUM ('MATCHED', 'OUTDATED');

-- CreateEnum
CREATE TYPE "SharedPlanCommentAuthorKind" AS ENUM ('USER', 'AGENT', 'REMOTE');

-- CreateTable
CREATE TABLE "shared_plan_comment_threads" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_thread_id" VARCHAR(128) NOT NULL,
    "status" "SharedPlanCommentThreadStatus" NOT NULL DEFAULT 'OPEN',
    "anchor" JSONB NOT NULL,
    "anchor_state" "SharedPlanCommentAnchorState" NOT NULL DEFAULT 'MATCHED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "plan_id" INTEGER NOT NULL,

    CONSTRAINT "shared_plan_comment_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_plan_comments" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_comment_id" VARCHAR(128) NOT NULL,
    "author_kind" "SharedPlanCommentAuthorKind" NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "thread_id" INTEGER NOT NULL,
    "author_user_id" INTEGER,

    CONSTRAINT "shared_plan_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_plan_comment_threads_external_id_key" ON "shared_plan_comment_threads"("external_id");
CREATE UNIQUE INDEX "shared_plan_comment_threads_plan_id_client_thread_id_key" ON "shared_plan_comment_threads"("plan_id", "client_thread_id");
CREATE INDEX "shared_plan_comment_threads_plan_id_created_at_idx" ON "shared_plan_comment_threads"("plan_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_plan_comments_external_id_key" ON "shared_plan_comments"("external_id");
CREATE UNIQUE INDEX "shared_plan_comments_thread_id_client_comment_id_key" ON "shared_plan_comments"("thread_id", "client_comment_id");
CREATE INDEX "shared_plan_comments_thread_id_created_at_idx" ON "shared_plan_comments"("thread_id", "created_at");
CREATE INDEX "shared_plan_comments_author_user_id_idx" ON "shared_plan_comments"("author_user_id");

-- AddForeignKey
ALTER TABLE "shared_plan_comment_threads" ADD CONSTRAINT "shared_plan_comment_threads_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "shared_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_plan_comments" ADD CONSTRAINT "shared_plan_comments_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "shared_plan_comment_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_plan_comments" ADD CONSTRAINT "shared_plan_comments_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
