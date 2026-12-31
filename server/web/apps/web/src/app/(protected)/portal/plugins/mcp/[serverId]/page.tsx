import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { validateRemoteControlCatalogParam } from '@/components/remote-control/plugins/plugin-detail-params';
import { RemoteControlMcpServerDetailPage } from '@/components/remote-control/plugins/mcp-server-detail';

export default async function PortalMcpServerDetailRoutePage({
  params,
}: {
  params: Promise<{ serverId: string }>;
}) {
  const { remoteControlEntitled } = await requirePortalPluginsAccess();

  const { serverId } = await params;
  const validServerId = validateRemoteControlCatalogParam(serverId);
  if (validServerId === null) {
    notFound();
  }

  if (!remoteControlEntitled) {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }

  return <RemoteControlMcpServerDetailPage />;
}
