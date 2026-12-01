import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { safeDisplayName } from '../../display-name';
import { toolError, type ToolError } from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ServerTargetResolver,
} from '../../types';
import {
  ORGANIZATION_TARGET_RESOLVER,
  canonicalUuidSchema,
  organizationConfirmationTarget,
  resolveOrgDestructive,
  resolveOrgWrite,
  type ResolvedOrganization,
} from './common';

export const teamNameSchema = z.string().trim().min(1).max(256);

export const organizationTeamOutputSchema = z.strictObject({
  teamId: canonicalUuidSchema,
  name: z.string().min(1).max(256),
  memberCount: z.number().int().nonnegative(),
});

export type OrganizationTeamOutput = z.infer<
  typeof organizationTeamOutputSchema
>;

export const TEAM_TARGET_RESOLVER = {
  argument: 'teamId',
  resourceKind: 'team',
  resolution: 'server_authoritative',
} as const satisfies ServerTargetResolver;

export type ResolvedTeamWriteTarget = {
  organization: ResolvedOrganization;
  team: OrganizationTeamOutput;
};

type OrganizationTeamLookup =
  | { ok: true; team: OrganizationTeamOutput }
  | { ok: false; error: ToolError };

/** Loads only a team owned by the already-authorized organization. */
async function lookupTeam(
  organization: ResolvedOrganization,
  teamId: string,
): Promise<OrganizationTeamLookup> {
  try {
    const team = await prisma.organizationTeam.findFirst({
      where: { organizationId: organization.id, externalId: teamId },
      select: {
        externalId: true,
        name: true,
        _count: { select: { users: true } },
      },
    });
    if (team === null) {
      return {
        ok: false,
        error: toolError('not_found', 'This team was not found.'),
      };
    }
    return {
      ok: true,
      team: {
        teamId: team.externalId,
        name: team.name,
        memberCount: team._count.users,
      },
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'internal_error',
        'The organization team could not be loaded.',
      ),
    };
  }
}

export async function resolveTeamWriteTarget(
  context: ServerAuthorizedToolContext,
  input: { organizationId: string; teamId: string },
): Promise<
  | { ok: true; target: ResolvedTeamWriteTarget }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrgWrite(context, input.organizationId, {
    minRole: 'ADMIN',
  });
  if (!resolved.ok) return resolved;

  const lookup = await lookupTeam(resolved.organization, input.teamId);
  if (!lookup.ok) return lookup;
  return {
    ok: true,
    target: { organization: resolved.organization, team: lookup.team },
  };
}

export type OrganizationTeamDestructiveResolution = Awaited<
  ReturnType<typeof resolveOrgDestructive>
>;

export async function resolveTeamDestructiveOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
): Promise<OrganizationTeamDestructiveResolution> {
  try {
    return await resolveOrgDestructive(context, organizationId, {
      minRole: 'ADMIN',
    });
  } catch (error) {
    return { ok: false, error: mapTeamWriteError(error) };
  }
}

export async function resolveTeamDestructiveTarget(
  context: ServerAuthorizedToolContext,
  input: { organizationId: string; teamId: string },
): Promise<
  | { ok: true; target: ResolvedTeamWriteTarget }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveTeamDestructiveOrganization(
    context,
    input.organizationId,
  );
  if (!resolved.ok) return resolved;

  const lookup = await lookupTeam(resolved.organization, input.teamId);
  if (!lookup.ok) return lookup;
  return {
    ok: true,
    target: { organization: resolved.organization, team: lookup.team },
  };
}

export async function organizationTeamExists(
  organization: ResolvedOrganization,
  teamId: string,
): Promise<boolean> {
  const team = await prisma.organizationTeam.findFirst({
    where: { organizationId: organization.id, externalId: teamId },
    select: { externalId: true },
  });
  return team !== null;
}

export async function resolveTeamCreateOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
): Promise<
  | { ok: true; organization: ResolvedOrganization }
  | { ok: false; error: ToolError }
> {
  return resolveOrgWrite(context, organizationId, {
    minRole: 'ADMIN',
  });
}

/** Returns the current team projection after a successful service write. */
export async function readOrganizationTeam(
  organization: ResolvedOrganization,
  teamId: string,
): Promise<OrganizationTeamLookup> {
  return lookupTeam(organization, teamId);
}

export function organizationTeamConfirmationTargets(
  organization: ResolvedOrganization,
  team?: OrganizationTeamOutput,
): ResolvedConfirmationTarget[] {
  const orgTarget = organizationConfirmationTarget(organization);
  const targets: ResolvedConfirmationTarget[] = [
    {
      resourceKind: 'organization',
      displayName:
        orgTarget.displayName.length > 0
          ? orgTarget.displayName
          : 'this organization',
    },
  ];
  if (team !== undefined) {
    const displayName = safeDisplayName(team.name);
    targets.push({
      resourceKind: 'team',
      displayName: displayName.length > 0 ? displayName : 'this team',
    });
  }
  return targets;
}

export const organizationTeamTargetResolvers = [
  ORGANIZATION_TARGET_RESOLVER,
  TEAM_TARGET_RESOLVER,
] as const;

/** Maps service failures to the stable, detail-free MCP error vocabulary. */
export function mapTeamWriteError(
  error: unknown,
  options: { duplicateName?: boolean } = {},
): ToolError {
  if (!(error instanceof TeamServiceError)) {
    return toolError(
      'internal_error',
      'The organization team could not be changed.',
    );
  }
  if (error.status === 400) {
    return toolError(
      'invalid_argument',
      'The organization team arguments are invalid.',
    );
  }
  if (error.status === 403) {
    return toolError(
      'role_required',
      'A higher organization role is required.',
    );
  }
  if (error.status === 404) {
    return toolError('not_found', 'This organization or team was not found.');
  }
  if (error.status === 409) {
    return options.duplicateName === true
      ? toolError('already_exists', 'A team with that name already exists.')
      : toolError(
          'conflict',
          'The organization team changed before this call completed.',
        );
  }
  return toolError(
    'internal_error',
    'The organization team could not be changed.',
  );
}
