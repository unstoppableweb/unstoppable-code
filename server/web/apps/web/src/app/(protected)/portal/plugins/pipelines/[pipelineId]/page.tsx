import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { validateRemoteControlPipelineIdParam } from '@/components/remote-control/plugins/plugin-detail-params';
import { RemoteControlPipelineDetailPage } from '@/components/remote-control/plugins/pipeline-detail';

export default async function PortalPipelineDetailRoutePage({
  params,
}: {
  params: Promise<{ pipelineId: string }>;
}) {
  const { remoteControlEntitled } = await requirePortalPluginsAccess();
  const { pipelineId } = await params;
  const validPipelineId = validateRemoteControlPipelineIdParam(pipelineId);
  if (validPipelineId === null) notFound();
  if (!remoteControlEntitled) {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }

  return <RemoteControlPipelineDetailPage />;
}
