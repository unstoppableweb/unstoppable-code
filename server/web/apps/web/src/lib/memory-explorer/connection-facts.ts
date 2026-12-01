import { isOrganizationMemoryEnabled } from '@/lib/feature-flags/organization-memory';
import { canEditMemorySettings } from '@/lib/teams/team-permissions';
import { requireMembership, TeamServiceError } from '@/lib/teams/team-service';
import type { ServerAuthorizedToolContext } from '@/lib/mcp-server/types';
import { toolError, type ToolError } from '@/lib/mcp-server/tool-errors';

export interface ConnectionMemoryExplorerAccess {
  organizationId: number;
  userId: number;
}

export type ConnectionMemoryExplorerResult =
  | { ok: true; access: ConnectionMemoryExplorerAccess }
  | { ok: false; error: ToolError };

const NOT_FOUND_MESSAGE = 'Memory facts were not found.';

function notFound(): ConnectionMemoryExplorerResult {
  return {
    ok: false,
    error: toolError('not_found', NOT_FOUND_MESSAGE),
  };
}

/**
 * Re-applies the browser Memory Explorer gates to the authenticated MCP user.
 * The internal organization ID is returned only after membership, role,
 * Personal-org, organization-memory, and Teams checks have all passed.
 */
export async function requireConnectionMemoryExplorerAccess(
  context: ServerAuthorizedToolContext,
  organizationExternalId: string,
): Promise<ConnectionMemoryExplorerResult> {
  let membership: Awaited<ReturnType<typeof requireMembership>>;
  try {
    membership = await requireMembership(
      context.user.id,
      organizationExternalId,
    );
  } catch (error) {
    if (error instanceof TeamServiceError) return notFound();
    throw error;
  }

  if (
    membership.orgExternalId !== organizationExternalId ||
    membership.isPersonal ||
    !canEditMemorySettings(membership.role)
  ) {
    return notFound();
  }

  if (!(await isOrganizationMemoryEnabled(membership.orgExternalId))) {
    return notFound();
  }

  return {
    ok: true,
    access: {
      organizationId: membership.orgId,
      userId: context.user.id,
    },
  };
}
