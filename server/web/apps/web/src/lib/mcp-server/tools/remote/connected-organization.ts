import { toolError, type ToolError } from '../../tool-errors';

export function connectedOrganizationError(input: object): ToolError | null {
  return !('organizationId' in input) || input.organizationId === undefined
    ? null
    : toolError(
        'host_unsupported',
        'Choosing an organization is not available on this host.',
      );
}
