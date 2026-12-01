import { getOrganizationDetail } from '@/lib/teams/team-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import type { OrganizationRole } from '@/lib/teams/types';
import { safeDisplayName } from '../../display-name';
import { toolError, type ToolError } from '../../tool-errors';
import type {
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ServerTargetResolver,
} from '../../types';
import {
  resolveOrgDestructive,
  organizationConfirmationTarget,
  resolveOrgWrite,
  type ResolvedOrganization,
} from './common';
import type { OrganizationRoleWire } from './common';

export const memberTargetResolver = {
  argument: 'memberId',
  resourceKind: 'member',
  resolution: 'server_authoritative',
} as const satisfies ServerTargetResolver;

const ROLE_FROM_WIRE = {
  owner: 'OWNER',
  admin: 'ADMIN',
  member: 'MEMBER',
} as const satisfies Record<OrganizationRoleWire, OrganizationRole>;

export function organizationRoleFromWire(
  role: OrganizationRoleWire,
): OrganizationRole {
  return ROLE_FROM_WIRE[role];
}

export type OrganizationMemberWriteTarget = {
  externalId: string;
  name: string;
  role: OrganizationRole;
};

export async function resolveOrganizationMemberWriteTarget(
  context: ServerAuthorizedToolContext,
  organization: ResolvedOrganization,
  memberId: string,
): Promise<OrganizationMemberWriteTarget> {
  const detail = await getOrganizationDetail(
    { id: context.user.id },
    organization.externalId,
  );
  const member = detail.members.find((candidate) => candidate.id === memberId);
  if (member === undefined) {
    throw new TeamServiceError(404, 'Member not found');
  }
  const displayName = safeDisplayName(member.name);
  return {
    externalId: member.id,
    name: displayName.length > 0 ? displayName : 'organization member',
    role: member.role,
  };
}

export function organizationMemberConfirmationTarget(
  member: OrganizationMemberWriteTarget,
): ResolvedConfirmationTarget {
  return { resourceKind: 'member', displayName: member.name };
}

export function organizationMemberConfirmationTargets(
  organization: ResolvedOrganization,
  member: OrganizationMemberWriteTarget,
): ResolvedConfirmationTarget[] {
  return [
    organizationConfirmationTarget(organization),
    organizationMemberConfirmationTarget(member),
  ];
}

export type OrganizationWriteErrorMessages = {
  invalidArgument: string;
  forbidden: string;
  notFound: string;
  conflict: string;
  internal: string;
};

/** Safe service error projection shared by the organization write adapters. */
export function mapOrganizationWriteError(
  error: unknown,
  messages: OrganizationWriteErrorMessages,
): ToolError {
  if (!(error instanceof TeamServiceError)) {
    return toolError('internal_error', messages.internal);
  }
  if (error.status === 400) {
    return toolError('invalid_argument', messages.invalidArgument);
  }
  if (error.status === 403) {
    return toolError('role_required', messages.forbidden);
  }
  if (error.status === 404) {
    return toolError('not_found', messages.notFound);
  }
  if (error.status === 409) {
    return toolError('conflict', messages.conflict);
  }
  return toolError('internal_error', messages.internal);
}

export type OrganizationWriteResolution = Awaited<
  ReturnType<typeof resolveOrgWrite>
>;

export async function resolveOrganizationWrite(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    minRole: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  },
  messages: OrganizationWriteErrorMessages,
): Promise<OrganizationWriteResolution> {
  try {
    return await resolveOrgWrite(context, organizationId, options);
  } catch (error) {
    return { ok: false, error: mapOrganizationWriteError(error, messages) };
  }
}

export type OrganizationDestructiveResolution = Awaited<
  ReturnType<typeof resolveOrgDestructive>
>;

export async function resolveOrganizationDestructive(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    minRole: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  },
  messages: OrganizationWriteErrorMessages,
): Promise<OrganizationDestructiveResolution> {
  try {
    return await resolveOrgDestructive(context, organizationId, options);
  } catch (error) {
    return { ok: false, error: mapOrganizationWriteError(error, messages) };
  }
}
