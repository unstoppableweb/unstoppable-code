import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { validateRemoteControlCatalogParam } from '@/components/remote-control/plugins/plugin-detail-params';
import { RemoteControlCollectionDetail } from '@/components/remote-control/plugins/collection-detail';

export default async function PortalCollectionDetailRoutePage({
  params,
}: {
  params: Promise<{ collectionId: string }>;
}) {
  const { remoteControlEntitled } = await requirePortalPluginsAccess();

  const { collectionId } = await params;
  const validCollectionId = validateRemoteControlCatalogParam(collectionId);
  if (validCollectionId === null) {
    notFound();
  }

  if (!remoteControlEntitled) {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }

  return <RemoteControlCollectionDetail />;
}
