import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

export function hasRemoteCommandReceipt(
  state: ExecutionState,
  commandId: string | undefined,
): boolean {
  return (
    commandId !== undefined &&
    state.portal_command_ids?.includes(commandId) === true
  );
}
