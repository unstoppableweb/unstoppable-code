import { requireCreationInvite } from './auth/sign-up-gate';
import { isAutoActivateSignupsEnabled } from './feature-flags/auto-activate-signups';
import {
  GUEST_USER_NAME,
  GUEST_USER_ROLE,
  GUEST_USER_STATUS,
} from './guest-user-constants';

/** The guest invariants, as the exact object shape the hook merges over input. */
const GUEST_USER_DEFAULTS = {
  name: GUEST_USER_NAME,
  role: GUEST_USER_ROLE,
  status: GUEST_USER_STATUS,
} as const;

type GuestUserDefaults = typeof GUEST_USER_DEFAULTS;

/**
 * `databaseHooks.user.create.before` body, kept in a sibling module so it can be
 * unit-tested without instantiating the full `betterAuth` config.
 *
 * Two mutually exclusive branches:
 *
 * - **Anonymous (browser guest) creation.** The Better Auth `anonymous` plugin
 *   calls `internalAdapter.createUser({ isAnonymous: true, ... })` with the
 *   plugin's own name (`"Anonymous"`) and none of Canopy's user columns, so this
 *   is the single point where the guest invariants are stamped on. They are
 *   applied unconditionally — NOT behind `canopy-web-auto-activate-signups` —
 *   because a `PENDING` guest is a broken guest (see `guest-user-constants.ts`),
 *   and both mints are already gated by `canopy-web-browser-guests`: the
 *   Better Auth catch-all route, and the mobile guest mint
 *   (`lib/mobile/guest-session-service.ts`), which also requires
 *   `canopy-web-mobile-guests`.
 * - **Ordinary signup.** When `canopy-web-auto-activate-signups` is enabled, new
 *   signups are created `ACTIVE` instead of the `PENDING` default (see
 *   `user.additionalFields.status` in `auth.ts`), bypassing the invite gate.
 *   When the flag is off the user is returned unchanged so the `PENDING` default
 *   applies.
 *
 * Under closed sign-up (`CANOPY_SIGN_UP`, CAN-7959) both branches are preceded
 * by `requireCreationInvite`: guests are refused, and anyone else needs an
 * invite usable by the address being created. The auto-activate flag reads
 * false under closed, so admitted accounts stay `PENDING` until `redeemInvite`.
 */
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
