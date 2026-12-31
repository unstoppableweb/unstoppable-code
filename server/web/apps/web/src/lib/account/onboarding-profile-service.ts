import { PROFILE_ROLES } from '@canopy/protocol/plugin-catalog';
import { prisma } from '@/lib/prisma';
import { isRecord } from '@/lib/api-utils';
import { toProfileRoleEnum } from '@/lib/account/profile-role';
import type { ProfileRole } from '../../../generated/enums';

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

const DETAIL_MAX_LENGTH = 280;

function parseDetail(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, DETAIL_MAX_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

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

export async function updateOnboardingProfile(
  userId: number,
  input: OnboardingProfileInput,
): Promise<OnboardingProfileView> {
  const data: OnboardingProfileInput = {};
  if ('profileRoles' in input || 'profileRole' in input) {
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

export const CONNECT_PROVIDERS_ONBOARDING_STEP = 'connect-providers-v1';

export const DATA_CHOICES_ONBOARDING_STEP = 'data-choices-v1';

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
