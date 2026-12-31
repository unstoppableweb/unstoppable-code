import type {
  ProviderKeyProvider,
  ProviderKeyStatus,
} from '@canopy/protocol/canopy-core';
import type { AccountOrganizationSettingsClient } from '../settings/settings-client';

export interface ProviderKeysClient {
  list(): Promise<readonly ProviderKeyStatus[]>;
  set(input: {
    readonly provider: ProviderKeyProvider;
    readonly apiKey: string;
    readonly expectedRevision?: number;
  }): Promise<ProviderKeyStatus>;
  clear(input: {
    readonly provider: ProviderKeyProvider;
    readonly expectedRevision?: number;
  }): Promise<ProviderKeyStatus>;
}

export function providerKeysClientFromSettings(
  settings: AccountOrganizationSettingsClient,
): ProviderKeysClient {
  return {
    list: async () =>
      (await settings.read('account.settings.model-providers.read', {})).keys,
    set: async (input) =>
      (await settings.write('account.settings.model-providers.save', input))
        .key,
    clear: async (input) =>
      (await settings.write('account.settings.model-providers.remove', input))
        .key,
  };
}
