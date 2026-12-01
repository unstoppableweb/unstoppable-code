import { isCanonicalUuid } from '@/lib/uuid';
import {
  ensureOrganizationInclusion,
  readExternalAgentAccess,
} from '@/lib/oauth-server/organization-inclusions';
import { requireMembership } from '@/lib/teams/team-service';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { toolError, type ToolError } from './tool-errors';
import type { OrganizationRole, ServerAuthorizedToolContext } from './types';

export type OrganizationTarget = {
  id: number;
  externalId: string;
  name: string;
  personal: boolean;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
};

const ACCESS_RANK = { read: 1, write: 2, destructive: 3 } as const;
const ROLE_RANK: Record<OrganizationRole, number> = {
  MEMBER: 1,
  ADMIN: 2,
  OWNER: 3,
};

function notFound(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'This organization was not found.'),
  };
}

export async function resolveOrganizationTarget(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    access: 'read' | 'write' | 'destructive';
    minRole: 'OWNER' | 'ADMIN' | 'MEMBER' | null;
  },
): Promise<
  | { ok: true; organization: OrganizationTarget }
  | { ok: false; error: ToolError }
> {
  if (!isCanonicalUuid(organizationId)) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'The organization ID is invalid.'),
    };
  }

  let membership: Awaited<ReturnType<typeof requireMembership>>;
  try {
    membership = await requireMembership(context.user.id, organizationId);
  } catch (error) {
    if (error instanceof TeamServiceError && error.status === 404) {
      return notFound();
    }
    throw error;
  }

  const organization: OrganizationTarget = {
    id: membership.orgId,
    externalId: membership.orgExternalId,
    name: membership.orgName,
    personal: membership.isPersonal,
    role: membership.role,
  };

  if (
    context.policy.organizations.mode === 'selected' &&
    !context.policy.organizations.organizationIds.includes(
      organization.externalId,
    )
  ) {
    return {
      ok: false,
      error: toolError(
        'organization_not_selected',
        'This connection does not include this organization.',
      ),
    };
  }

  const override = context.policy.organizations.overrides.find(
    (entry) => entry.organizationId === organization.externalId,
  );
  if (
    override !== undefined &&
    ACCESS_RANK[override.access] < ACCESS_RANK[options.access]
  ) {
    return {
      ok: false,
      error: toolError(
        'organization_not_selected',
        'This connection has lower access to this organization.',
      ),
    };
  }

  const inclusion = organization.personal
    ? null
    : await ensureOrganizationInclusion({
        connectionId: context.connection.id,
        organizationId: organization.id,
        organizationExternalId: organization.externalId,
        subject: {
          userExternalId: context.user.externalId,
          clientId: context.clientId,
        },
        now: context.now,
        db: context.db,
      });

  if (
    options.minRole !== null &&
    ROLE_RANK[organization.role] < ROLE_RANK[options.minRole]
  ) {
    return {
      ok: false,
      error: toolError(
        'role_required',
        'A higher organization role is required.',
      ),
    };
  }

  if (!organization.personal) {
    if (inclusion !== null && inclusion.ownerRemovedAt !== null) {
      return {
        ok: false,
        error: toolError(
          'organization_policy_denied',
          'An owner removed this organization from this connection.',
        ),
      };
    }
    const access =
      (
        await readExternalAgentAccess(context.db, [organization.externalId])
      ).get(organization.externalId) ?? 'allowed';
    if (access === 'not_allowed') {
      return {
        ok: false,
        error: toolError(
          'organization_policy_denied',
          "This organization's owner doesn't allow outside agents.",
        ),
      };
    }
    if (access === 'read_only' && options.access !== 'read') {
      return {
        ok: false,
        error: toolError(
          'organization_policy_denied',
          "This organization's owner allows outside agents to read only.",
        ),
      };
    }
  }

  return { ok: true, organization };
}

/**
 * A per-call check for resources owned by an organization: the owner, as
 * `resolveOrganizationTarget` sees it at `access`, or null when this
 * connection may not see that organization's resources. Results are cached
 * per organization so a list resolves each owner once. User-owned resources
 * never need it.
 */
export function organizationOwnerFilter(
  context: ServerAuthorizedToolContext,
  access: 'read' | 'write' | 'destructive',
): (organizationId: string) => Promise<OrganizationTarget | null> {
  const cache = new Map<string, Promise<OrganizationTarget | null>>();
  return (organizationId) => {
    let resolved = cache.get(organizationId);
    if (resolved === undefined) {
      resolved = resolveOrganizationTarget(context, organizationId, {
        access,
        minRole: null,
      }).then((result) => (result.ok ? result.organization : null));
      cache.set(organizationId, resolved);
    }
    return resolved;
  };
}
