import { type JSX, useEffect, useMemo } from 'react';
import {
  LiveShareSharedWithYouSection,
  type LiveShareRemoveFromSidebarResult,
} from '@canopy/ui-app/sharing';
import { Surface } from '@canopy/ui-shared/components';
import { LiveShareViewerPage } from './LiveShareViewerPage';
import {
  openLiveShare,
  removeLiveShareFromSidebar,
  startLiveShareViewer,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

/** The sidebar's "Shared with you" (CAN-10120); renders nothing when empty. */
export function DesktopLiveShareSharedWithYou(): JSX.Element | null {
  useEffect(() => startLiveShareViewer(), []);
  const rows = useLiveShareViewerStore((state) => state.rows);
  const dismissed = useLiveShareViewerStore((state) => state.dismissed);
  const openGrantId = useLiveShareViewerStore((state) => state.openGrantId);
  const mentioned = useLiveShareViewerStore((state) => state.mentioned);
  const mentionedGrants = useMemo(
    () => new Set(Object.keys(mentioned)),
    [mentioned],
  );
  return (
    <LiveShareSharedWithYouSection
      rows={rows.filter((row) => !dismissed.has(row.grantId))}
      selectedGrantId={openGrantId}
      onOpen={(row): void => openLiveShare(row.grantId)}
      onRemove={(row): Promise<LiveShareRemoveFromSidebarResult> =>
        removeLiveShareFromSidebar(row.grantId)
      }
      mentioned={mentionedGrants}
    />
  );
}

/**
 * The open live share, in the window's own frame (D22), until the person
 * closes it or opens something else (`lib/mainContentCoverLeave.ts`). It
 * replaces the page in the content area: App hides the pages under it and
 * makes them inert while it shows (CAN-10474).
 */
export function DesktopLiveShareViewer(): JSX.Element | null {
  const openGrantId = useLiveShareViewerStore((state) => state.openGrantId);
  if (openGrantId === null) return null;
  return (
    // No z-index: the pages it replaces are hidden, not under it. Sized by
    // the content area's card, not the window (`page` is min-h-screen).
    <Surface
      variant="app-pane"
      className="absolute inset-0 flex"
      data-testid="live-share-page"
    >
      <LiveShareViewerPage key={openGrantId} grantId={openGrantId} />
    </Surface>
  );
}
