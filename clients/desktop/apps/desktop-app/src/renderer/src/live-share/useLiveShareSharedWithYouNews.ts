import { useEffect } from 'react';
import { liveShareRowHasNews } from '@canopy/protocol/live-share';
import {
  startLiveShareViewer,
  useLiveShareViewerStore,
} from './live-share-viewer-store';

export function useLiveShareSharedWithYouNews(): boolean {
  useEffect(() => startLiveShareViewer(), []);
  return useLiveShareViewerStore((state) =>
    state.rows.some(
      (row) =>
        !state.dismissed.has(row.grantId) &&
        (state.mentioned[row.grantId] !== undefined ||
          liveShareRowHasNews(row)),
    ),
  );
}
