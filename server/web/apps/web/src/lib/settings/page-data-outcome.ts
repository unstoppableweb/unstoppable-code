import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';

/**
 * The result of one authorized settings read. Services never call
 * `notFound()` or `redirect()`: the web route loaders map these outcomes onto
 * their existing navigation behavior, and the hosted settings endpoints map
 * them onto HTTP statuses.
 */
export type SettingsReadOutcome<T> =
  | { status: 'ok'; data: T }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export const SETTINGS_NOT_FOUND = { status: 'not_found' } as const;
export const SETTINGS_FORBIDDEN = { status: 'forbidden' } as const;

export function settingsReadOk<T>(data: T): SettingsReadOutcome<T> {
  return { status: 'ok', data };
}

/**
 * The authenticated viewer a settings read runs for. The caller resolved it
 * from the request session; services trust nothing else about identity.
 */
export interface SettingsViewer {
  /** The ACTIVE, non-guest, non-service account the session belongs to. */
  readonly user: CurrentAccountUser;
  /**
   * The identity browser-targeted flags evaluate. Defaults to `user`. The web
   * account pages pass their Better Auth session user so their flag context
   * stays exactly what it was before the reads moved here.
   */
  readonly flagUser?: BrowserFeatureFlagUser;
}

export function settingsFlagUser(
  viewer: SettingsViewer,
): BrowserFeatureFlagUser {
  return viewer.flagUser ?? viewer.user;
}
