import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import type { LDContext } from '@launchdarkly/node-server-sdk';
import { cache } from 'react';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';

export interface BrowserFeatureFlagUser {
  id?: number | string;
  externalId?: string | null;
  email: string;
  name?: string | null;
  role?: string | null;
  personalOrganizationExternalId?: string | null;
  organizationExternalIds?: readonly string[];
  organizationTeamExternalIds?: readonly string[];
}

export function normalizeFeatureFlagEmail(value: string): string {
  return value.trim().toLowerCase();
}

function sortUnique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))].sort();
}

const loadFlagMembership = cache((email: string) =>
  prisma.user.findUnique({
    where: { email },
    include: {
      organizationUsers: {
        where: { organization: VISIBLE_ORGANIZATION_WHERE },
        include: {
          organization: {
            select: { externalId: true },
          },
        },
      },
      organizationTeamUsers: {
        include: {
          organizationTeam: {
            select: { externalId: true },
          },
        },
      },
    },
  }),
);

export async function buildBrowserUserFeatureFlagContext(
  user: BrowserFeatureFlagUser,
): Promise<LDContext> {
  if (user.organizationExternalIds && user.organizationTeamExternalIds) {
    return {
      kind: 'user',
      key: user.externalId ?? user.email,
      email: normalizeFeatureFlagEmail(user.email),
      name: user.name ?? undefined,
      role: user.role ?? undefined,
      organizationIds: sortUnique(
        user.organizationExternalIds.filter(
          (id) => id !== user.personalOrganizationExternalId,
        ),
      ),
      teamIds: sortUnique(user.organizationTeamExternalIds),
    };
  }

  const dbUser = await loadFlagMembership(user.email);

  return {
    kind: 'user',
    key: dbUser?.externalId ?? user.externalId ?? user.email,
    email: normalizeFeatureFlagEmail(dbUser?.email ?? user.email),
    name: dbUser?.name ?? user.name ?? undefined,
    role: dbUser?.role ?? user.role ?? undefined,
    organizationIds: sortUnique(
      dbUser?.organizationUsers.map(
        (membership) => membership.organization.externalId,
      ) ?? [],
    ),
    teamIds: sortUnique(
      dbUser?.organizationTeamUsers.map(
        (membership) => membership.organizationTeam.externalId,
      ) ?? [],
    ),
  };
}

export function buildApiUserFeatureFlagContext(
  user: Pick<
    CurrentCanopyApiUser,
    | 'externalId'
    | 'email'
    | 'name'
    | 'role'
    | 'organizationExternalIds'
    | 'personalOrganizationExternalId'
    | 'organizationTeamExternalIds'
  >,
): LDContext {
  return {
    kind: 'user',
    key: user.externalId,
    email: normalizeFeatureFlagEmail(user.email),
    name: user.name,
    role: user.role,
    organizationIds: sortUnique(
      user.organizationExternalIds.filter(
        (id) => id !== user.personalOrganizationExternalId,
      ),
    ),
    teamIds: sortUnique(user.organizationTeamExternalIds),
  };
}
