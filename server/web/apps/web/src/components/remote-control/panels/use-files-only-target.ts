import { useState } from 'react';
import { usePairedChatsServed } from '@/components/chat/paired-chat-thread';
import { useWorkspaceCapabilities } from '@canopy/app-state';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { offersFilesOnly } from '@/lib/remote-control/files-only-computer';
import type { RemoteControlPanelRegistryContext } from './remote-control-panel-registry';

export function useFilesOnlyTarget({
  state,
  target: { workspaceLocalId, worktreeLocalId },
  opening,
}: RemoteControlPanelRegistryContext): {
  live: boolean;
  layout: boolean;
  chats: boolean;
} {
  const capabilities = useWorkspaceCapabilities(workspaceLocalId);
  const live = offersFilesOnly(capabilities);
  const served = usePairedChatsServed(workspaceLocalId);
  const key = JSON.stringify([workspaceLocalId, worktreeLocalId, opening]);
  const [kept, setKept] = useState<{
    key: string;
    mode?: boolean;
    chats?: boolean;
  }>({ key });
  const { mode, chats }: Partial<typeof kept> = kept.key === key ? kept : {};
  const attached =
    capabilities !== WEB_CAPABILITIES &&
    state.workspaces.some(({ localId }) => localId === workspaceLocalId);
  const next = {
    key,
    mode: mode ?? (attached ? live : undefined),
    chats: served ?? chats,
  };
  if (kept.key !== key || next.mode !== mode || next.chats !== chats)
    setKept(next);
  return { live, layout: mode ?? live, chats: next.chats === true };
}
