import { z } from 'zod';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import { prisma } from '@/lib/prisma';
import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import type { ServerAuthorizedToolContext } from '../../types';

export const libraryKindSchema = z.enum([
  'skill',
  'agent',
  'pipeline',
  'plugin',
  'collection',
  'automation',
]);

export type LibraryKind = z.infer<typeof libraryKindSchema>;
export const LIBRARY_ITEM_NOT_FOUND_MESSAGE = 'The library item was not found.';

/**
 * Adapts the live MCP principal to the compatibility shape used by the
 * existing library services. The synthetic API-key fields satisfy that
 * in-process service contract only; this function never creates or returns a
 * credential.
 */
export async function libraryApiUser(
  context: ServerAuthorizedToolContext,
): Promise<CurrentCanopyApiUser> {
  const user = await prisma.user.findUnique({
    where: { id: context.user.id },
    select: {
      id: true,
      externalId: true,
      name: true,
      email: true,
      image: true,
      role: true,
      status: true,
      isAnonymous: true,
      isServiceAccount: true,
      organizationUsers: {
        where: { organization: VISIBLE_ORGANIZATION_WHERE },
        orderBy: { organizationId: 'asc' },
        include: {
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        where: {
          organizationTeam: {
            organization: VISIBLE_ORGANIZATION_WHERE,
          },
        },
        include: {
          organizationTeam: {
            select: { id: true, organizationId: true, externalId: true },
          },
        },
      },
    },
  });

  if (
    user === null ||
    user.externalId !== context.user.externalId ||
    user.status !== 'ACTIVE' ||
    user.isAnonymous ||
    user.isServiceAccount
  ) {
    throw new Error('The MCP user is no longer eligible for library access.');
  }

  return {
    // These are compatibility-only values for existing in-process services.
    // MCP never has or fabricates an API key, bearer token, or session token.
    apiKeyId: 0,
    apiKeySource: 'MANUAL',
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    image: user.image,
    role: user.role,
    status: user.status,
    isAnonymous: user.isAnonymous,
    isServiceAccount: user.isServiceAccount,
    ...projectUserOrganizationContext(user),
  };
}
