import type { ProfileRoleId } from '@canopy/protocol/plugin-catalog';
import type { NavigationMode } from '../types/navigation-mode';

export {
  isNavigationMode,
  NAVIGATION_MODES,
  type NavigationMode,
} from '../types/navigation-mode';

export const CODE_MODE_PROFILE_ROLES: ReadonlySet<ProfileRoleId> =
  new Set<ProfileRoleId>(['software-engineer', 'engineering-leader']);

export function navigationModeForRole(
  role: ProfileRoleId | null | undefined,
): NavigationMode {
  if (role === null || role === undefined) return 'code';
  return CODE_MODE_PROFILE_ROLES.has(role) ? 'code' : 'work';
}
