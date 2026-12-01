import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { parseRemoteControlSkillIdParam } from '@/components/remote-control/plugins/skill-detail-params';
import { RemoteControlSkillDetail } from '@/components/remote-control/plugins/skill-detail';

/**
 * `/portal/plugins/skills/[skillId]` — the skill detail page (PR 6 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md), replacing the
 * desktop's `SkillDetailOverlay` with a real deep-linkable route.
 *
 * The shared gate resolves authentication and portal availability
 * server-side. `skillId` arrives from the router as the RAW,
 * still percent-encoded composite `sourceId/name` skill key; it is split,
 * decoded, and parsed into the two plain identifiers `portal.skills.read`
 * requires before it
 * ever reaches a portal command payload, and path-shaped values (`..`,
 * backslashes, extra or empty segments) are rejected with 404.
 */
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
