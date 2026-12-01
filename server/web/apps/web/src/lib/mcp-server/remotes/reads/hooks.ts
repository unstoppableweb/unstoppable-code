import type {
  RemoteControlSessionShellState,
  RemoteControlStateSnapshotPayload,
} from '@canopy/protocol/remote-control/shell';
import { worktreeLocalIdFromParent } from '@canopy/protocol/remote-control/shell';
import { isRecord } from './snapshot';

export type AgentHookReadInput = {
  sessionId: number;
  localWorkspaceId: string;
  localWorktreeId: string;
};
export type AgentHookRead = {
  hooks: RemoteControlSessionShellState['hookDescriptors'];
  hasSnapshot: boolean;
};

/** Project a correlated observation while its asynchronous cache projection catches up. */
export function projectRemoteControlAgentHooks(
  snapshot: RemoteControlStateSnapshotPayload,
  input: AgentHookReadInput,
): AgentHookRead['hooks'] {
  const hooks: AgentHookRead['hooks'] = [];
  for (const entity of snapshot.entities) {
    if (entity.entityType !== 'hook_descriptor' || !isRecord(entity.payload))
      continue;
    const payload = entity.payload;
    const readString = (key: string): string | undefined =>
      typeof payload[key] === 'string' ? payload[key] : undefined;
    const workspaceLocalId = readString('workspaceLocalId');
    const worktreeLocalId =
      readString('worktreeLocalId') ??
      worktreeLocalIdFromParent(entity.parentLocalId, workspaceLocalId) ??
      undefined;
    if (
      workspaceLocalId !== input.localWorkspaceId ||
      worktreeLocalId !== input.localWorktreeId
    )
      continue;
    hooks.push({
      localId: entity.localId,
      name: readString('name') ?? entity.localId,
      hookKey: readString('hookKey') ?? readString('hookId') ?? entity.localId,
      triggerName: readString('triggerName') ?? '',
      workspaceLocalId,
      worktreeLocalId,
      paused: typeof payload.paused === 'boolean' ? payload.paused : undefined,
      runDisabledReason: readString('runDisabledReason'),
    });
  }
  return hooks;
}
