import { useEffect } from 'react';
import { liveShareRowHasNews } from '@canopy/protocol/live-share';
import {
  startLiveShareViewer,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

/**
 * Whether "Shared with you" holds something new (CAN-10740): an invite never
 * opened, activity since the person last looked, or a mention. A boolean
 * selector, so the sidebar renders again only when the answer changes.
 * Starts the viewer's feed itself.
 */
export function useLiveShareSharedWithYouNews(): boolean {
  // The section isn't mounted while it's hidden; the rows still come in.
  useEffect(() => startLiveShareViewer(), []);
  // Only rows still listed count: a mention of a share that ended or was
  // removed can't be opened, so it never clears.
  return useLiveShareViewerStore((state) =>
    state.rows.some(
      (row) =>
        !state.dismissed.has(row.grantId) &&
        (state.mentioned[row.grantId] !== undefined ||
          liveShareRowHasNews(row)),
    ),
  );
}
