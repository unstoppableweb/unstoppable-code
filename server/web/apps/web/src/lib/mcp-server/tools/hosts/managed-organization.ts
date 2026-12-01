import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { derivedCloudProjectOrganizationId } from '../cloud/common';

export type ManagedOrganization =
  | { ok: true; organizationId: string }
  | { ok: false; error: ToolError };

/** The caller's organizationId, or the one that owns the project. */
export async function managedProjectOrganization(
  context: ServerAuthorizedToolContext,
  input: { organizationId?: string; projectId: string },
): Promise<ManagedOrganization> {
  if (input.organizationId !== undefined) {
    return { ok: true, organizationId: input.organizationId };
  }
  const organizationId = await derivedCloudProjectOrganizationId(
    context,
    input.projectId,
  );
  return organizationId === null
    ? {
        ok: false,
        error: toolError('not_found', 'This project was not found.'),
      }
    : { ok: true, organizationId };
}
