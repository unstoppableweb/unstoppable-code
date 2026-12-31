import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { readRemoteControlContext } from '../remoteControlStore';
import { useWorkspaceContextStore } from '../workspaceContextStore';

export function localSendOwner(projectId: string): number | undefined {
  if (
    isPairedComputerId(projectId) ||
    isWebCoreScope(projectId) ||
    readRemoteControlContext().mode !== 'local'
  )
    return undefined;
  return useWorkspaceContextStore.getState().accountEpoch;
}

export function ownsLocalSend(owner: number | undefined): boolean {
  return (
    owner === undefined ||
    owner === useWorkspaceContextStore.getState().accountEpoch
  );
}

export function watchLocalSendOwner(
  owner: number | undefined,
  changed: () => void,
): () => void {
  if (owner === undefined) return () => undefined;
  const stop = useWorkspaceContextStore.subscribe((state) => {
    if (state.accountEpoch === owner) return;
    stop();
    changed();
  });
  return stop;
}
