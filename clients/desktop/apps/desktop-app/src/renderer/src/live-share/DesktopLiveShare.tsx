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

export function DesktopLiveShareViewer(): JSX.Element | null {
  const openGrantId = useLiveShareViewerStore((state) => state.openGrantId);
  if (openGrantId === null) return null;
  return (
    <Surface
      variant="app-pane"
      className="absolute inset-0 flex"
      data-testid="live-share-page"
    >
      <LiveShareViewerPage key={openGrantId} grantId={openGrantId} />
    </Surface>
  );
}
