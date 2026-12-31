import { isPairedProviderConfigured } from '@/lib/config/social-provider-settings';
import { loggerFor } from '@/lib/logger';
import { getOAuthTokenStorageMode } from '@/lib/oauth-token-storage-mode';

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

export function isCloudGitConnectOffered(): boolean {
  return isCloudGitEnabled() && isPairedProviderConfigured('github');
}
