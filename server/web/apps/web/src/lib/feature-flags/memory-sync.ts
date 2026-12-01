import {
  MEMORY_SYNC_CAPABILITY,
  PROJECT_IDENTITY_CAPABILITY,
} from '@canopy/protocol/memory-sync';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import { prisma } from '@/lib/prisma';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import {
  buildApiUserFeatureFlagContext,
  buildBrowserUserFeatureFlagContext,
  type BrowserFeatureFlagUser,
} from './context';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const ROLLOUT_FLAG = SERVER_ONLY_FEATURE_FLAGS.memorySyncEnabled;

/**
 * The cloud memory sync rollout for a desktop caller: whether `/account`
 * mints `memory-sync-v1` and `project-identity-v1`, the memory sync and
 * project identity routes accept the account, and its Personal
 * registrations merge duplicates.
 */
export async function isMemorySyncEnabledForApiUser(
  user: CurrentCanopyApiUser,
): Promise<boolean> {
  return serverOnlyVariation(
    ROLLOUT_FLAG.key,
    buildApiUserFeatureFlagContext(user),
  );
}

/**
 * The same rollout for a signed-in browser user: whether the web Memory page
 * and its `/api/account/memory-sync` routes serve the account (CAN-5193).
 */
export async function isMemorySyncEnabledForBrowserUser(
  user: BrowserFeatureFlagUser,
): Promise<boolean> {
  return serverOnlyVariation(
    ROLLOUT_FLAG.key,
    await buildBrowserUserFeatureFlagContext(user),
  );
}

/**
 * The same rollout for a memory scope's owner, read by the memory worker
 * with no request: the context the API builds for the same account, from
 * the owner's stored row and visible memberships (the API context leaves the
 * Personal organization out either way). False for a missing, inactive or
 * guest owner.
 */
export async function isMemorySyncEnabledForUserId(
  userId: number,
): Promise<boolean> {
  const owner = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      externalId: true,
      email: true,
      name: true,
      role: true,
      status: true,
      isAnonymous: true,
      organizationUsers: {
        where: { organization: VISIBLE_ORGANIZATION_WHERE },
        select: {
          organizationId: true,
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        select: {
          organizationTeamId: true,
          organizationTeam: {
            select: { organizationId: true, externalId: true },
          },
        },
      },
    },
  });
  if (owner === null || owner.status !== 'ACTIVE' || owner.isAnonymous) {
    return false;
  }
  return serverOnlyVariation(
    ROLLOUT_FLAG.key,
    buildApiUserFeatureFlagContext({
      ...owner,
      ...projectUserOrganizationContext(owner),
    }),
  );
}

/** Mints both capabilities the rollout gates, or withholds both. */
export function applyMemorySyncCapabilities(
  capabilities: readonly string[],
  enabled: boolean,
): string[] {
  const others = capabilities.filter(
    (capability) =>
      capability !== MEMORY_SYNC_CAPABILITY &&
      capability !== PROJECT_IDENTITY_CAPABILITY,
  );
  return enabled
    ? [...others, MEMORY_SYNC_CAPABILITY, PROJECT_IDENTITY_CAPABILITY]
    : others;
}
