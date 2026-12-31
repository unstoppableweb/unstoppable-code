import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';

export type SettingsReadOutcome<T> =
  | { status: 'ok'; data: T }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export const SETTINGS_NOT_FOUND = { status: 'not_found' } as const;
export const SETTINGS_FORBIDDEN = { status: 'forbidden' } as const;

export function settingsReadOk<T>(data: T): SettingsReadOutcome<T> {
  return { status: 'ok', data };
}

export interface SettingsViewer {
  readonly user: CurrentAccountUser;
  readonly flagUser?: BrowserFeatureFlagUser;
}

export function settingsFlagUser(
  viewer: SettingsViewer,
): BrowserFeatureFlagUser {
  return viewer.flagUser ?? viewer.user;
}
