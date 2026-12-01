import { resolveOrganizationTarget } from '../../organization-target';
import type { OrganizationTarget } from '../../organization-target';
import type { ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

/** Apply connection policy before the memory-specific, non-oracular gates. */
export async function resolveMemoryTarget(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  access: 'read' | 'write',
): Promise<
  | { ok: true; organization: OrganizationTarget | null }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrganizationTarget(context, organizationId, {
    access,
    // Role and Teams are checked by the authorized memory wrappers so their
    // denials keep the route's empty/opaque response instead of a role error.
    minRole: null,
  });
  if (!resolved.ok && resolved.error.code === 'not_found') {
    return { ok: true, organization: null };
  }
  return resolved;
}
