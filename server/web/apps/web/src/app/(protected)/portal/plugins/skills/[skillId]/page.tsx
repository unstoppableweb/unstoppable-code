import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { parseRemoteControlSkillIdParam } from '@/components/remote-control/plugins/skill-detail-params';
import { RemoteControlSkillDetail } from '@/components/remote-control/plugins/skill-detail';

export default async function PortalSkillDetailRoutePage({
  params,
}: {
  params: Promise<{ skillId: string }>;
}) {
  const { remoteControlEntitled } = await requirePortalPluginsAccess();

  const { skillId } = await params;
  const parts = parseRemoteControlSkillIdParam(skillId);
  if (parts === null) {
    notFound();
  }

  if (!remoteControlEntitled) {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }

  return <RemoteControlSkillDetail />;
}
