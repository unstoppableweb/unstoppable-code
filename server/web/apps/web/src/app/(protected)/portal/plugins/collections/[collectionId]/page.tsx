import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { notFound } from 'next/navigation';
import { requirePortalPluginsAccess } from '../../plugins-access';
import { validateRemoteControlCatalogParam } from '@/components/remote-control/plugins/plugin-detail-params';
import { RemoteControlCollectionDetail } from '@/components/remote-control/plugins/collection-detail';

/**
 * `/portal/plugins/collections/[collectionId]` — the collection detail page
 * (PR 8 of docs/planning/2026-08-27-portal-plugins-section/design.md).
 *
 * The shared gate resolves authentication and portal availability
 * server-side. The route param arrives still percent-encoded from the
 * router; it is decoded and validated with the PR-5 catalog-param vocabulary before it
 * ever reaches a portal command payload: Collection ids are plain (no
 * namespace slash), so path-shaped values (`/`, `..`, backslashes, empty
 * segments) are rejected with 404.
 */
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
