import 'server-only';
import type {
  AccountCloudChatsPageData,
  AccountModelProvidersPageData,
} from '@canopy/protocol/settings';
import {
  ProviderKeyError,
  readProviderKeyStatuses,
} from './provider-key-service';

/**
 * `/account/model-providers` first-screen data, or `null` while the
 * provider-keys flag is off or the account can't hold keys, so the web route
 * redirects and `settings.pageData` answers not found. The service re-checks
 * the flag on every read.
 */
export async function readModelProvidersPageData(
  userId: number,
): Promise<AccountModelProvidersPageData | null> {
  try {
    return {
      kind: 'account.model-providers',
      data: { keys: await readProviderKeyStatuses(userId) },
    };
  } catch (error) {
    if (
      error instanceof ProviderKeyError &&
      (error.kind === 'flag_off' || error.kind === 'user_unavailable')
    )
      return null;
    throw error;
  }
}

/**
 * `/account/cloud-chats` first-screen data: the Model providers key status
 * while cloud provider keys are on, and whether the cloud delegation limits
 * are on (`delegationEnabled`, evaluated by the caller for the same viewer).
 * `null` when neither section is on, so the web route answers not found and
 * `settings.pageData` answers `not_found`.
 */
export async function readCloudChatsPageData(
  userId: number,
  delegationEnabled: boolean,
): Promise<AccountCloudChatsPageData | null> {
  const providerKeys = await readModelProvidersPageData(userId);
  if (providerKeys === null && !delegationEnabled) return null;
  return {
    kind: 'account.cloud-chats',
    data: {
      providerKeys: providerKeys?.data ?? null,
      delegation: delegationEnabled,
    },
  };
}
