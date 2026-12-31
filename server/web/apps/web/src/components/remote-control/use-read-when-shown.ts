import { useEffect } from 'react';
import { fileViewerKey, useFileViewerStore } from '@canopy/app-state';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import {
  usePanelHostState,
  usePanelVisible,
} from '@canopy/ui-app/panel-contexts';
import { isFilesOnlyRootId } from '@/lib/canopy-client/files-only-root-id';

export function useReadWhenShown(
  request: RemoteControlFileReadPayload | null,
): void {
  const tabVisible = usePanelVisible();
  const hostVisible = usePanelHostState().visible !== false;
  const openFile = useFileViewerStore((state) => state.openFile);
  const unread = useFileViewerStore((state) => {
    if (!isFilesOnlyRootId(request?.fileRootLocalId ?? request?.repoId))
      return null;
    const file = request && state.files[fileViewerKey(request)];
    return file?.status === 'idle' && file.preview === null
      ? file.request
      : null;
  });
  useEffect(() => {
    if (unread !== null && tabVisible && hostVisible) void openFile(unread);
  }, [unread, tabVisible, hostVisible, openFile]);
}
