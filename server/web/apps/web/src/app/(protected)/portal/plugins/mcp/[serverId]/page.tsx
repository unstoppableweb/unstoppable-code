import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { validateRemoteControlCatalogParam } from '@/components/remote-control/plugins/plugin-detail-params';
import { RemoteControlMcpServerDetailPage } from '@/components/remote-control/plugins/mcp-server-detail';

/**
 * `/portal/plugins/mcp/[serverId]` — the MCP server detail page (PR 7 of
 * docs/planning/2026-08-27-portal-plugins-section/design.md), the
 * deep-linkable route behind the MCP tab's server rows.
 *
 * The shared gate resolves authentication and portal availability
 * server-side. The still-percent-encoded `serverId` is decoded and
 * validated with the PR-5
 * catalog-param vocabulary before it ever reaches a portal command payload:
 * standalone server ids are plain identifiers, so no namespace slash is
 * allowed and path-shaped values (`..`, `/`, backslashes, NUL) are rejected with 404.
 */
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
