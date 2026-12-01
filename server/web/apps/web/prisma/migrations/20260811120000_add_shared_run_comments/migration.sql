-- CreateEnum
CREATE TYPE "SharedRunCommentThreadStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateEnum
CREATE TYPE "SharedRunCommentAnchorState" AS ENUM ('MATCHED', 'ORPHANED');

-- AlterTable
ALTER TABLE "shared_runs" ADD COLUMN "comment_revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "shared_run_comment_threads" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_thread_id" VARCHAR(128) NOT NULL,
    "status" "SharedRunCommentThreadStatus" NOT NULL DEFAULT 'OPEN',
    "anchor" JSONB NOT NULL,
    "anchor_state" "SharedRunCommentAnchorState" NOT NULL DEFAULT 'MATCHED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "run_id" INTEGER NOT NULL,

    CONSTRAINT "shared_run_comment_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_run_comments" (
    "id" SERIAL NOT NULL,
    "external_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "client_comment_id" VARCHAR(128) NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "thread_id" INTEGER NOT NULL,
    "author_user_id" INTEGER,

    CONSTRAINT "shared_run_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_run_comment_threads_external_id_key" ON "shared_run_comment_threads"("external_id");
CREATE UNIQUE INDEX "shared_run_comment_threads_run_id_client_thread_id_key" ON "shared_run_comment_threads"("run_id", "client_thread_id");
CREATE INDEX "shared_run_comment_threads_run_id_created_at_idx" ON "shared_run_comment_threads"("run_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shared_run_comments_external_id_key" ON "shared_run_comments"("external_id");
CREATE UNIQUE INDEX "shared_run_comments_thread_id_client_comment_id_key" ON "shared_run_comments"("thread_id", "client_comment_id");
CREATE INDEX "shared_run_comments_thread_id_created_at_idx" ON "shared_run_comments"("thread_id", "created_at");
CREATE INDEX "shared_run_comments_author_user_id_idx" ON "shared_run_comments"("author_user_id");

-- AddForeignKey
ALTER TABLE "shared_run_comment_threads" ADD CONSTRAINT "shared_run_comment_threads_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "shared_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_run_comments" ADD CONSTRAINT "shared_run_comments_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "shared_run_comment_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shared_run_comments" ADD CONSTRAINT "shared_run_comments_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
