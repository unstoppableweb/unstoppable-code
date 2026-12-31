import type { JSX } from 'react';
import { SidebarOfflineRow } from '@canopy/ui-app/sidebar';
import {
  cloudChatsNeedAccount,
  useCanopyCloudAccountPresence,
} from '@/hooks/useCanopyCloudConnected';
import type { CloudCoworkSidebarModel } from './useCloudCoworkSidebar';

export function CloudCoworkOfflineRow({
  model,
}: {
  model: CloudCoworkSidebarModel;
}): JSX.Element | null {
  const presence = useCanopyCloudAccountPresence();
  if (model.status !== 'offline') return null;
  if (cloudChatsNeedAccount(presence, model.rows.workspaces.length))
    return null;
  return (
    <SidebarOfflineRow
      label="Cloud chats are offline"
      onReconnect={model.reconnect}
      data-testid="sidebar-cloud-cowork-offline"
      reconnectTestId="sidebar-cloud-cowork-reconnect"
    />
  );
}
