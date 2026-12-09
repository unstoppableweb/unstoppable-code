import type {
  OrgProjectDetail,
  OrgProjectGrant,
} from '@canopy/protocol/org-projects';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import {
  AuthorizedOrgProjectDetailLoadError,
  loadAuthorizedOrgProjectDetail,
} from '@/lib/tracked-workspaces/authorized-org-project';
import { TrackedWorkspaceServiceError } from '@/lib/tracked-workspaces/errors';
import {
  ORGANIZATION_TARGET_RESOLVER,
  organizationConfirmationTarget,
  resolveOrgWrite,
  type ResolvedOrganization,
} from './common';
import { safeDisplayName } from '../../display-name';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

export type AuthorizedOrgProject = {
  organization: ResolvedOrganization;
  detail: OrgProjectDetail;
};

export type AuthorizedOrgProjectResult =
  | { ok: true; project: AuthorizedOrgProject }
  | { ok: false; error: ToolError };

/** Resolve the caller's explicit organization and live ADMINISTER access. */
export async function resolveAuthorizedOrgProject(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  projectId: string,
): Promise<AuthorizedOrgProjectResult> {
  try {
    const organization = await resolveOrgWrite(context, organizationId, {
      minRole: null,
    });
    if (!organization.ok) return organization;
    const detail = await loadAuthorizedOrgProjectDetail(
      context.user,
      organization.organization.externalId,
      projectId,
    );
    if (
      detail === null ||
      detail.organizationId !== organization.organization.externalId
    ) {
      return {
        ok: false,
        error: toolError(
          'not_found',
          'The organization project was not found.',
        ),
      };
    }
    return {
      ok: true,
      project: { organization: organization.organization, detail },
    };
  } catch (error) {
    return { ok: false, error: mapProjectWriteError(error) };
  }
}

/** The route uses the same service error statuses; keep inaccessible IDs opaque. */
export function mapProjectWriteError(error: unknown): ToolError {
  const underlyingError =
    error instanceof AuthorizedOrgProjectDetailLoadError
      ? error.originalError
      : error;
  if (underlyingError instanceof TrackedWorkspaceServiceError) {
    if (underlyingError.status === 400) {
      return toolError('invalid_argument', underlyingError.message);
    }
    if (underlyingError.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (underlyingError.status === 404) {
      return toolError('not_found', 'The organization project was not found.');
    }
    if (underlyingError.status === 409) {
      return toolError(
        'conflict',
        'The organization project changed since you last loaded it.',
      );
    }
  }
  if (underlyingError instanceof TeamServiceError) {
    if (underlyingError.status === 400) {
      return toolError('invalid_argument', underlyingError.message);
    }
    if (underlyingError.status === 403) {
      return toolError(
        'role_required',
        'A higher organization role is required.',
      );
    }
    if (underlyingError.status === 404) {
      return toolError('not_found', 'The organization project was not found.');
    }
    if (underlyingError.status === 409) {
      return toolError(
        'conflict',
        'The organization project changed since you last loaded it.',
      );
    }
  }
  return toolError(
    'internal_error',
    'The organization project could not be changed.',
  );
}

export function projectConfirmationTargets(
  project: AuthorizedOrgProject,
): { resourceKind: string; displayName: string }[] {
  const projectName = safeDisplayName(project.detail.name);
  const organizationName = safeDisplayName(project.organization.name);
  return [
    {
      resourceKind: 'organization_project',
      displayName:
        projectName.length > 0 ? projectName : 'organization project',
    },
    organizationConfirmationTarget({
      ...project.organization,
      name: organizationName.length > 0 ? organizationName : 'organization',
    }),
  ];
}

export const PROJECT_CONFIRMATION_TARGET_RESOLVERS = [
  {
    argument: 'projectId',
    resourceKind: 'organization_project',
    resolution: 'server_authoritative',
  },
  ORGANIZATION_TARGET_RESOLVER,
] as const;

/** Mirrors the service's private-project share confirmation condition. */
export function requiresPrivateShareConfirmation(
  detail: OrgProjectDetail,
  grants: readonly OrgProjectGrant[],
): boolean {
  if (detail.visibility !== 'private') return false;
  return grants.some((grant) => {
    switch (grant.principal.type) {
      case 'organization':
      case 'team':
        return true;
      case 'user':
        return grant.principal.userId !== detail.createdBy.id;
    }
  });
}
