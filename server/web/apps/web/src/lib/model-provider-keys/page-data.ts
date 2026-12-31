import 'server-only';
import type {
  AccountCloudChatsPageData,
  AccountModelProvidersPageData,
} from '@canopy/protocol/settings';
import {
  ProviderKeyError,
  readProviderKeyStatuses,
} from './provider-key-service';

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
