import type { SettingsNavigationPort } from './settings-navigation';

export interface SettingsSelectionStorage {
  readOrganizationId(accountId: string): string | null;
  writeOrganizationId(accountId: string, organizationId: string | null): void;
}

export interface SettingsReplayPrivacy {
  readonly blockClassName: string;
  readonly maskClassName: string;
}

export interface SettingsHostPorts {
  readonly navigation: SettingsNavigationPort;
  readonly storage: SettingsSelectionStorage;
  readonly privacy: SettingsReplayPrivacy;
  readonly paymentHandoffAvailable: boolean;
}
