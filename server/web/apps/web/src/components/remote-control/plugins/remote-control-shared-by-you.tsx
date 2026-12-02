'use client';

import { useCallback, useMemo, type JSX } from 'react';
import {
  MarketplaceOwnerRow,
  useResourceContext,
} from '@canopy/ui-app/capability';
import {
  sharedByYouRow,
  marketplaceShareLink,
  SHARED_LINK_KIND_LABELS,
  type SharedLinkKind,
} from '@canopy/ui-app/sharing';
import { copyTextToClipboard } from '@canopy/ui-shared/primitives/CopyButton';
import { marketplaceUnsharedNotice } from '@canopy/ui-shared/lib/marketplace-unshare';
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
import type { RemoteControlSharedByYouResource } from './shared-detail-unshare';

/** The web has no browser-session route that removes only a public link. */
export const REMOTE_CONTROL_REMOVE_LINK_DESKTOP_ONLY =
  'Remove the public link from the desktop app.';

/** Why a kind's account share cannot be deleted from the browser session. */
export function remoteControlUnshareDesktopOnlyReason(
  kind: SharedLinkKind,
): string {
  return `Unshare this ${SHARED_LINK_KIND_LABELS[kind]} from the desktop app.`;
}

/**
 * The web's "Shared by you" section (CAN-4842). The account row deletes the
 * share through the browser session, then returns to where Marketplace
 * opened the detail unless `onAccountUnshared` keeps the page; the
 * public-link row explains it is removed from the desktop app. The account
 * row's Copy link copies the member link through the browser clipboard
 * (CAN-5452).
 */
export function RemoteControlSharedByYou({
  resource,
  onAccountUnshared,
  presentation,
}: {
  resource: RemoteControlSharedByYouResource;
  /**
   * Runs instead of leaving the page after the account share is deleted,
   * for pages that outlive the share (the installed plugin's Manage view).
   */
  onAccountUnshared?: () => void;
  presentation?: 'dialog';
}): JSX.Element | null {
  const { kind, shareId, publicId, name, facts } = resource;
  const { personalOrganizationId } = useResourceContext();
  const toasts = useRemoteControlToastStore();
  const notify = useShareNotify();
  const removed = useRemoteControlUnshareState();
  const returnToList = useRemoteControlMarketplaceReturn(
    remoteControlMarketplaceTypePath(kind),
  );
  const row = useMemo(
    () =>
      sharedByYouRow(facts, personalOrganizationId, {
        identity: `${kind}:${shareId}`,
        deleteShare: remoteControlSharedUnshareAvailable(kind)
          ? {
              available: true,
              run: async (): Promise<void> => {
                await deleteRemoteControlSharedResource(kind, shareId);
                removed.mark(kind, shareId, publicId);
              },
            }
          : {
              available: false,
              reason: remoteControlUnshareDesktopOnlyReason(kind),
            },
        revokePublicLink: {
          available: false,
          reason: REMOTE_CONTROL_REMOVE_LINK_DESKTOP_ONLY,
        },
        copy: {
          link: marketplaceShareLink(resource.origin, kind, shareId),
          port: { write: copyTextToClipboard, notify },
        },
      }),
    [
      facts,
      kind,
      notify,
      personalOrganizationId,
      publicId,
      removed,
      resource.origin,
      shareId,
    ],
  );
  const onUnshared = useCallback(
    (mode: 'delete' | 'revoke'): void => {
      if (mode !== 'delete') return;
      toasts.add({ type: 'success', message: marketplaceUnsharedNotice(name) });
      if (onAccountUnshared) onAccountUnshared();
      else returnToList();
    },
    [name, onAccountUnshared, returnToList, toasts],
  );
  return (
    <MarketplaceOwnerRow
      key={`${kind}:${shareId}`}
      kind={kind}
      name={name}
      row={row}
      presentation={presentation}
      onUnshared={onUnshared}
    />
  );
}
