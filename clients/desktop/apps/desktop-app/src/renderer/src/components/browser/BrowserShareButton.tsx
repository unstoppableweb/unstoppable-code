import type { JSX } from 'react';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import { SHARE_ACTION_LABEL } from '@canopy/ui-shared/components';
import {
  SharedArtifactShareButton,
  useSharedArtifactShareControl,
} from '@canopy/ui-app/shared-artifacts';
import {
  fileUrlToAbsolutePath,
  isBrowserRenderedFile,
} from '@/lib/openFileInBrowserPanel';
import { useWorkspaceFileShareSource } from '@/lib/shared-artifacts/workspace-file-share-source';
import {
  requestShare,
  useShareHostAvailable,
} from '@/stores/shareRequestStore';

/**
 * Share on the in-app browser's bar while it shows an HTML file from this
 * worktree (CAN-8230). It shares the file as
 * saved on disk, under the same source as the file viewer's Share, so both
 * show the same audience; the dialog proposes the page's `<title>`. Any
 * other page (a web address, a file outside the worktree) has no Share.
 */
export function BrowserShareButton({
  snapshot,
}: {
  readonly snapshot: BrowserSessionSnapshot;
}): JSX.Element | null {
  const shareHostAvailable = useShareHostAvailable();
  const control = useSharedArtifactShareControl(shareHostAvailable);
  const path = fileUrlToAbsolutePath(snapshot.url);
  const page = path !== null && isBrowserRenderedFile(path) ? path : null;
  const source = useWorkspaceFileShareSource(
    snapshot.projectId,
    snapshot.worktreeId,
    page,
    control.state !== 'hidden',
  );
  if (control.state === 'hidden') return null;
  if (source === null || source.type === 'chatVisual') return null;
  const filename = source.relativePath.split('/').pop() ?? source.relativePath;
  return (
    <SharedArtifactShareButton
      source={source}
      control={control}
      ariaLabel={`${SHARE_ACTION_LABEL} ${filename}`}
      dataTestId="browser-share"
      onShare={(anchor): void => {
        requestShare(
          { kind: 'artifact', source, title: filename },
          {
            source: 'browser_preview',
            ...(anchor === null ? {} : { anchor }),
            ...(anchor !== null && anchor.ownerDocument !== document
              ? { ownerDocument: anchor.ownerDocument }
              : {}),
          },
        );
      }}
    />
  );
}
