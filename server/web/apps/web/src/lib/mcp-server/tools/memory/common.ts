import { resolveOrganizationTarget } from '../../organization-target';
import type { OrganizationTarget } from '../../organization-target';
import type { ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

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
    minRole: null,
  });
  if (!resolved.ok && resolved.error.code === 'not_found') {
    return { ok: true, organization: null };
  }
  return resolved;
}
