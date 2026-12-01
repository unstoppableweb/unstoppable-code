import { cloudGitActionRoute } from '@/lib/cloud/cloud-git-action-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Pull the chat's repository worktree (REG-3025): owner only, the branch
 * and head the user saw, absent while the Cloud Git gate is off.
 */
export const POST = cloudGitActionRoute('pull');
