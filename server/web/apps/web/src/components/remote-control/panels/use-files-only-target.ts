import { useState } from 'react';
import { useWorkspaceCapabilities } from '@canopy/app-state';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';
import { offersFilesOnly } from '@/lib/remote-control/files-only-computer';
import type { RemoteControlPanelRegistryContext } from './remote-control-panel-registry';

export function useFilesOnlyTarget({
  state,
  target: { workspaceLocalId, worktreeLocalId },
  opening,
}: RemoteControlPanelRegistryContext): { live: boolean; layout: boolean } {
  const capabilities = useWorkspaceCapabilities(workspaceLocalId);
  const live = offersFilesOnly(capabilities);
  const key = JSON.stringify([workspaceLocalId, worktreeLocalId, opening]);
  const [kept, setKept] = useState<{ key: string; mode?: boolean }>({ key });
  const mode = kept.key === key ? kept.mode : undefined;
  const attached =
    capabilities !== WEB_CAPABILITIES &&
    state.workspaces.some(({ localId }) => localId === workspaceLocalId);
  if (kept.key !== key || (attached && mode === undefined))
    setKept({ key, mode: attached ? live : undefined });
  return { live, layout: mode ?? live };
}
