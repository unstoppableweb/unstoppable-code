import { PROFILE_ROLES } from '@canopy/protocol/plugin-catalog';
import { prisma } from '@/lib/prisma';
import { isRecord } from '@/lib/api-utils';
import { toProfileRoleEnum } from '@/lib/account/profile-role';
import type { ProfileRole } from '../../../generated/enums';

/**
 * Read/write layer for the desktop and web onboarding answers (CAN-1009, CAN-3033).
 *
 * Both surfaces save to the authenticated account. Desktop also projects its
 * local answers on login and startup. Catalog targeting reads selected roles through a narrow lookup
 * rather than adding profile data to authenticated-user hydration.
 */

/** Fields a caller may write. Omitted keys are left untouched; `null` clears. */
export interface OnboardingProfileInput {
  profileRole?: ProfileRole | null;
  profileRoles?: ProfileRole[];
  profileRoleDetail?: string | null;
  attributionSource?: string | null;
  attributionSourceDetail?: string | null;
}

export interface OnboardingProfileView {
  profileRole: ProfileRole | null;
  profileRoles: ProfileRole[];
  profileRoleDetail: string | null;
  attributionSource: string | null;
  attributionSourceDetail: string | null;
}

/** Free-text answers are user-authored; clamp before they reach the column. */
const DETAIL_MAX_LENGTH = 280;

function parseDetail(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, DETAIL_MAX_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

/** Empty/null clears a selection; malformed arrays reject the whole update. */
function parseSelectedRoles(value: unknown): ProfileRole[] | null {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length > PROFILE_ROLES.length) return null;
  const roles: ProfileRole[] = [];
  for (const item of value) {
    const role = toProfileRoleEnum(item);
    if (role === null) return null;
    if (!roles.includes(role)) roles.push(role);
  }
  return roles;
}

/**
 * Parses the shared browser/desktop PATCH contract without trusting either
 * caller's transport. Unknown role ids are dropped; an otherwise empty body
 * is rejected so client bugs cannot silently succeed.
 */
export function parseOnboardingProfileUpdate(
  value: unknown,
): OnboardingProfileInput | null {
  if (!isRecord(value)) return null;

  const parsed: OnboardingProfileInput = {};
  if (value.profileRole === null) {
    parsed.profileRole = null;
  } else {
    const role = toProfileRoleEnum(value.profileRole);
    if (role !== null) parsed.profileRole = role;
  }

  if ('profileRoles' in value) {
    const roles = parseSelectedRoles(value.profileRoles);
    // A malformed full selection must never apply a partial primary-role write.
    if (roles === null) return null;
    parsed.profileRoles = roles;
  }

  for (const key of [
    'profileRoleDetail',
    'attributionSourceDetail',
    'attributionSource',
  ] as const) {
    const detail = parseDetail(value[key]);
    if (detail !== undefined) parsed[key] = detail;
  }

  return Object.keys(parsed).length > 0 ? parsed : null;
}

const VIEW_SELECT = {
  profileRole: true,
  profileRoles: true,
  profileRoleDetail: true,
  attributionSource: true,
  attributionSourceDetail: true,
} as const;

/** One account read supplies matching roles and the legacy analytics primary. */
export async function getRecommendationProfile(
  userId: number,
): Promise<{ profileRole: ProfileRole | null; profileRoles: ProfileRole[] }> {
  const row = await prisma.userOnboardingProfile.findUnique({
    where: { userId },
    select: { profileRole: true, profileRoles: true },
  });
  const profileRole = row?.profileRole ?? null;
  const profileRoles = row?.profileRoles?.length
    ? row.profileRoles
    : profileRole
      ? [profileRole]
      : [];
  return { profileRole, profileRoles };
}

/**
 * Upserts the supplied fields. Keys absent from `input` are omitted from the
 * write entirely, so a partial patch cannot blank a field the caller never
 * mentioned — the distinction between "not supplied" and "explicitly cleared"
 * is load-bearing for a wizard that submits one step at a time.
 */
export async function updateOnboardingProfile(
  userId: number,
  input: OnboardingProfileInput,
): Promise<OnboardingProfileView> {
  const data: OnboardingProfileInput = {};
  if ('profileRoles' in input || 'profileRole' in input) {
    // Full selections are authoritative. A legacy single-role write replaces
    // the list too, so changing roles on an older client cannot leave stale roles.
    const roles =
      input.profileRoles ?? (input.profileRole ? [input.profileRole] : []);
    data.profileRoles = [...new Set(roles)];
    data.profileRole =
      input.profileRole && data.profileRoles.includes(input.profileRole)
        ? input.profileRole
        : (data.profileRoles[0] ?? null);
  }
  if ('profileRoleDetail' in input) {
    data.profileRoleDetail = input.profileRoleDetail;
  }
  if ('attributionSource' in input) {
    data.attributionSource = input.attributionSource;
  }
  if ('attributionSourceDetail' in input) {
    data.attributionSourceDetail = input.attributionSourceDetail;
  }

  return prisma.userOnboardingProfile.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
    select: VIEW_SELECT,
  });
}

/** The web first-visit "Connect your subscriptions" card (CAN-7502). */
export const CONNECT_PROVIDERS_ONBOARDING_STEP = 'connect-providers-v1';

/**
 * The signed-in one-time "What you share" sheet: saved once per account,
 * whatever was chosen. The choices themselves live in the browser's
 * cookie-consent cookie, not here.
 */
export const DATA_CHOICES_ONBOARDING_STEP = 'data-choices-v1';

/**
 * Records a finished or skipped web onboarding step. One statement in the
 * database: the profile row may not exist yet, and appending an existing
 * step adds nothing, so a retried or concurrent write is harmless.
 */
export async function markWebOnboardingCompleted(
  userId: number,
  step: string,
): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO user_onboarding_profiles (user_id, web_onboarding_completed, updated_at)
    VALUES (${userId}, ARRAY[${step}]::text[], now())
    ON CONFLICT (user_id) DO UPDATE SET
      web_onboarding_completed = CASE
        WHEN ${step} = ANY(user_onboarding_profiles.web_onboarding_completed)
          THEN user_onboarding_profiles.web_onboarding_completed
        ELSE array_append(user_onboarding_profiles.web_onboarding_completed, ${step})
      END,
      updated_at = now()
  `;
}

/** Whether this account finished or skipped a web onboarding step. */
export async function hasCompletedWebOnboarding(
  userId: number,
  step: string,
): Promise<boolean> {
  const row = await prisma.userOnboardingProfile.findUnique({
    where: { userId },
    select: { webOnboardingCompleted: true },
  });
  return row?.webOnboardingCompleted.includes(step) === true;
}
