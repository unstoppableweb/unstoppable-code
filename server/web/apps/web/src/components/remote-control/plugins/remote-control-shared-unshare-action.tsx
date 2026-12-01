'use client';

import type { CustomizeRowMenuItem } from '@canopy/ui-shared/components/CustomizeRowMenu';

import { useCallback, useEffect, useMemo, type JSX } from 'react';
import {
  useMarketplaceUnshare,
  useResourceContext,
  useMarketplaceCopyLinkMenuItem,
  type UseMarketplaceUnshareOptions,
} from '@canopy/ui-app/capability';
import {
  sharedByYouAudienceCount,
  marketplaceShareLink,
  marketplaceLinkAccess,
  type SharedLinkKind,
  type MarketplaceLinkAccess,
  type SharedByYouFacts,
} from '@canopy/ui-app/sharing';
import { copyTextToClipboard } from '@canopy/ui-shared/primitives/CopyButton';
import { DetailMoreMenu } from '@canopy/ui-shared/components/DetailMoreMenu';
import {
  marketplaceUnsharedNotice,
  marketplaceUnshareMenuLabel,
} from '@canopy/ui-shared/lib/marketplace-unshare';
import {
  useRemoteControlToastStore,
  useShareNotify,
} from '@/components/remote-control/notifications/remote-control-toast-context';
import {
  remoteControlMarketplaceTypePath,
  useRemoteControlMarketplaceReturn,
} from './marketplace-detail-breadcrumbs';
import {
  deleteRemoteControlSharedResource,
  remoteControlSharedUnshareAvailable,
} from './remote-control-shared-unshare';
import { useRemoteControlUnshareState } from './remote-control-shared-unshare-state';

/**
 * What a route passes when the viewer's member-scoped verdict allows the
 * delete. The route renders nothing for a viewer without `canDelete === true`.
 */
export interface RemoteControlSharedResourceUnshare {
  kind: SharedLinkKind;
  /** The account share's canonical id for its kind; see `deleteRemoteControlSharedResource`. */
  shareId: string;
  /**
   * An agent's public share id. Unsharing revokes the public link, so its
   * directory card drops too; the other kinds' cards use `shareId`.
   */
  publicId?: string;
  name: string;
  ownerName: string | null;
}

/**
 * The shared Unshare's options, bound to the browser-session DELETE. After
 * the server acknowledges, it confirms with a toast. A detail page (`leave`)
 * then returns to where Marketplace opened it, or the kind's tab for a direct
 * link; a list row stays on its tab, where the removed row drops.
 */
function useRemoteControlUnshareOptions(
  resource: RemoteControlSharedResourceUnshare,
  { leave }: { leave: boolean },
): UseMarketplaceUnshareOptions {
  const { kind, shareId, publicId, name, ownerName } = resource;
  const toasts = useRemoteControlToastStore();
  const removed = useRemoteControlUnshareState();
  const onBack = useRemoteControlMarketplaceReturn(
    remoteControlMarketplaceTypePath(kind),
  );
  const onUnshare = useCallback(async () => {
    await deleteRemoteControlSharedResource(kind, shareId);
    removed.mark(kind, shareId, publicId);
  }, [kind, publicId, removed, shareId]);
  const onUnshared = useCallback((): void => {
    toasts.add({ type: 'success', message: marketplaceUnsharedNotice(name) });
    if (leave) onBack();
  }, [leave, name, onBack, toasts]);
  return { kind, name, ownerName, onUnshare, onUnshared };
}

/**
 * The shared Unshare last in a detail's ⋯ More menu (CAN-4266), with the
 * same confirmation. It leads the page actions, before Share and Install.
 * A skill's owner also gets Copy link for the member link before Unshare
 * (CAN-5452); other kinds copy it from their Shared by you row.
 */
export function RemoteControlSharedResourceUnshareMenu({
  resource,
  audienceFacts,
  origin,
  copy,
}: {
  resource: RemoteControlSharedResourceUnshare;
  /** The Shared by you facts; two audiences read the item "Unshare all". */
  audienceFacts?: SharedByYouFacts;
  origin?: string;
  copy?: { link: string; access: MarketplaceLinkAccess } | null;
}): JSX.Element {
  const unshare = useMarketplaceUnshare(
    useRemoteControlUnshareOptions(resource, { leave: true }),
  );
  const { personalOrganizationId } = useResourceContext();
  const label = marketplaceUnshareMenuLabel(
    audienceFacts
      ? sharedByYouAudienceCount(audienceFacts, personalOrganizationId)
      : 0,
  );
  const notify = useShareNotify();
  const copyPort = useMemo(
    () => ({ write: copyTextToClipboard, notify }),
    [notify],
  );
  const link = marketplaceShareLink(origin, resource.kind, resource.shareId);
  const access = audienceFacts
    ? marketplaceLinkAccess(audienceFacts, personalOrganizationId)
    : null;
  const copyLinkItem = useMarketplaceCopyLinkMenuItem(
    copy ?? (link && access ? { link, access } : null),
    copyPort,
  );
  return (
    <>
      <DetailMoreMenu
        name={resource.name}
        items={[
          ...(copyLinkItem ? [copyLinkItem] : []),
          { ...unshare.item, label },
        ]}
        triggerTestId="plugins-entry-detail-more"
        menuTestId="plugins-entry-detail-menu"
      />
      {unshare.dialog}
    </>
  );
}

/** Publishes the loaded action without owning or replacing the interactive row. */
export function RemoteControlSharedResourceUnshareRow({
  resource,
  onAction,
}: {
  resource: RemoteControlSharedResourceUnshare;
  onAction: (
    action: Pick<CustomizeRowMenuItem, 'onSelect' | 'disabled'>,
  ) => void;
}): JSX.Element {
  const { open, disabled, dialog } = useMarketplaceUnshare(
    useRemoteControlUnshareOptions(resource, { leave: false }),
  );
  useEffect(() => {
    onAction({ onSelect: open, disabled });
  }, [open, disabled, onAction]);
  return <>{dialog}</>;
}

export function RemoteControlSharedResourceMoreMenu({
  name,
  copy,
  unshare,
  audienceFacts,
  origin,
}: {
  name: string;
  copy?: { link: string; access: MarketplaceLinkAccess } | null;
  unshare?: RemoteControlSharedResourceUnshare;
  audienceFacts?: SharedByYouFacts;
  origin?: string;
}): JSX.Element | null {
  const notify = useShareNotify();
  const item = useMarketplaceCopyLinkMenuItem(copy ?? null, {
    write: copyTextToClipboard,
    notify,
  });
  if (unshare && remoteControlSharedUnshareAvailable(unshare.kind))
    return (
      <RemoteControlSharedResourceUnshareMenu
        resource={unshare}
        audienceFacts={audienceFacts}
        origin={origin}
        copy={copy}
      />
    );
  return item ? (
    <DetailMoreMenu
      name={name}
      items={[item]}
      triggerTestId="plugins-entry-detail-more"
      menuTestId="plugins-entry-detail-menu"
    />
  ) : null;
}
