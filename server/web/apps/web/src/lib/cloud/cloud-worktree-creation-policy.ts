export const CLOUD_WORKTREE_CREATION_ENV = 'CLOUD_WORKTREE_CREATION_ENABLED';

export function isCloudWorktreeCreationReady(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    return env[CLOUD_WORKTREE_CREATION_ENV] === 'true';
  } catch {
    return false;
  }
}
