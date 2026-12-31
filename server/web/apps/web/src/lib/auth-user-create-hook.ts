import { requireCreationInvite } from './auth/sign-up-gate';
import { isAutoActivateSignupsEnabled } from './feature-flags/auto-activate-signups';
import {
  GUEST_USER_NAME,
  GUEST_USER_ROLE,
  GUEST_USER_STATUS,
} from './guest-user-constants';

const GUEST_USER_DEFAULTS = {
  name: GUEST_USER_NAME,
  role: GUEST_USER_ROLE,
  status: GUEST_USER_STATUS,
} as const;

type GuestUserDefaults = typeof GUEST_USER_DEFAULTS;

export async function applyUserCreateDefaults<
  TUser extends Record<string, unknown>,
>(
  user: TUser,
  context?: { path?: string } | null,
): Promise<{
  data: TUser | (TUser & { status: 'ACTIVE' }) | (TUser & GuestUserDefaults);
}> {
  await requireCreationInvite(user, context);

  if (user.isAnonymous === true) {
    return { data: { ...user, ...GUEST_USER_DEFAULTS } };
  }

  if (await isAutoActivateSignupsEnabled()) {
    return { data: { ...user, status: 'ACTIVE' } };
  }

  return { data: user };
}
