import { toolError, type ToolError } from '../../tool-errors';

/** Organization selection is never inferred or forwarded on a connected host. */
export function connectedOrganizationError(input: object): ToolError | null {
  return !('organizationId' in input) || input.organizationId === undefined
    ? null
    : toolError(
        'host_unsupported',
        'Choosing an organization is not available on this host.',
      );
}
