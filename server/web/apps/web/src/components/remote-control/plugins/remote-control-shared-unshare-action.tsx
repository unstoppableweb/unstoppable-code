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

export interface RemoteControlSharedResourceUnshare {
  kind: SharedLinkKind;
  shareId: string;
  publicId?: string;
  name: string;
  ownerName: string | null;
}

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

export function RemoteControlSharedResourceUnshareMenu({
  resource,
  audienceFacts,
  origin,
  copy,
}: {
  resource: RemoteControlSharedResourceUnshare;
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
