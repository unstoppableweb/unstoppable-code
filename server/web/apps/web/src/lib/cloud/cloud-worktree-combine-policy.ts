export const CLOUD_WORKTREE_COMBINE_ENV = 'CLOUD_WORKTREE_COMBINE_ENABLED';

export function isCloudWorktreeCombineEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_WORKTREE_COMBINE_ENV] === 'true';
  } catch {
    return false;
  }
}
