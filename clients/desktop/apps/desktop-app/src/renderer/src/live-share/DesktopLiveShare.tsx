import { type JSX, useEffect } from 'react';
import { LiveShareSharedWithYouSection } from '@canopy/ui-app/sharing';
import { Surface } from '@canopy/ui-shared/components';
import { LiveShareViewerPage } from './LiveShareViewerPage';
import {
  openLiveShare,
  startLiveShareViewer,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

/** The sidebar's "Shared with you" (CAN-10120); renders nothing when empty. */
export function DesktopLiveShareSharedWithYou(): JSX.Element | null {
  useEffect(() => startLiveShareViewer(), []);
  const rows = useLiveShareViewerStore((state) => state.rows);
  const dismissed = useLiveShareViewerStore((state) => state.dismissed);
  const openGrantId = useLiveShareViewerStore((state) => state.openGrantId);
  return (
    <LiveShareSharedWithYouSection
      rows={rows.filter((row) => !dismissed.has(row.grantId))}
      selectedGrantId={openGrantId}
      onOpen={(row): void => openLiveShare(row.grantId)}
    />
  );
}

/**
 * The open live share over the main content area, in the window's own
 * frame (D22), until the person closes it or opens something else.
 */
export function DesktopLiveShareViewerOverlay(): JSX.Element | null {
  const openGrantId = useLiveShareViewerStore((state) => state.openGrantId);
  if (openGrantId === null) return null;
  return (
    <Surface
      variant="page"
      className="absolute inset-0 z-20 flex"
      data-testid="live-share-overlay"
    >
      <LiveShareViewerPage key={openGrantId} grantId={openGrantId} />
    </Surface>
  );
}
