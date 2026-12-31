import type {
  SettingsEvent,
  SettingsReadMap,
  SettingsReadName,
  SettingsSubscriptionScope,
  SettingsWriteMap,
  SettingsWriteName,
} from '@canopy/protocol/settings';

export interface AccountOrganizationSettingsClient {
  read<K extends SettingsReadName>(
    operation: K,
    input: SettingsReadMap[K]['input'],
  ): Promise<SettingsReadMap[K]['result']>;
  write<K extends SettingsWriteName>(
    operation: K,
    input: SettingsWriteMap[K]['input'],
  ): Promise<SettingsWriteMap[K]['result']>;
  subscribe(
    scope: SettingsSubscriptionScope,
    listener: (event: SettingsEvent) => void,
  ): () => void;
}
