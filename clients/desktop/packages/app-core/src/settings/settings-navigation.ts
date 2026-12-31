import type { SettingsRoute } from '@canopy/protocol/settings';

export type SettingsOAuthProvider = 'github' | 'google';

export interface SettingsNavigationPort {
  navigate(route: SettingsRoute): void;
  replaceQuery(route: SettingsRoute): void;
  back(): void;
  href(route: SettingsRoute): string;
  openExternal(url: string): void;
  openOAuth(provider: SettingsOAuthProvider): void;
}
