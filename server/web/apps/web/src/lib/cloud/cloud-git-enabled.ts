import { isPairedProviderConfigured } from '@/lib/config/social-provider-settings';
import { loggerFor } from '@/lib/logger';
import { getOAuthTokenStorageMode } from '@/lib/oauth-token-storage-mode';

/**
 * Whether this deployment offers Cloud Git (Connect GitHub for cloud,
 * repository projects, worktrees, changed files and pull requests) to every
 * signed-in cloud user. It opens only once the deployment has explicitly opted
 * into encrypted token storage: `legacy`, `read-encrypted` and an invalid mode
 * all keep it closed. Revocation routes deliberately do not require it, and
 * callers keep their own sign-in, guest, cloud agents and ownership checks.
 */
export function isCloudGitEnabled(): boolean {
  try {
    return getOAuthTokenStorageMode() === 'encrypted';
  } catch (error) {
    loggerFor('cloud-git').warn('Cloud Git storage mode unreadable', {
      error,
    });
    return false;
  }
}

/**
 * Whether the settings offer GitHub for cloud work: Cloud Git, and GitHub
 * sign-in configured (CAN-7959), since Connect GitHub links through the
 * GitHub OAuth provider. Only the settings surfaces use this. The other
 * `isCloudGitEnabled` callers also serve repository worktrees that already
 * exist (changes, diffs, commits, scripts), which need no GitHub sign-in, and
 * their GitHub calls fail on the missing linked account by themselves.
 */
export function isCloudGitConnectOffered(): boolean {
  return isCloudGitEnabled() && isPairedProviderConfigured('github');
}
