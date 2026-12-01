-- CAN-6882 (cloud pipelines CP-48): the pull request state a cloud worktree
-- repository's hooks last fired from, so the PR sweep fires each change once.
-- Nullable: a repository is baselined the first time the sweep sees it.

ALTER TABLE "cloud_worktree_repositories" ADD COLUMN "pull_request_hook_state" JSONB;
