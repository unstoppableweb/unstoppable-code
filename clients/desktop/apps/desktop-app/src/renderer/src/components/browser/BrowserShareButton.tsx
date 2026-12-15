import type { JSX } from 'react';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import {
  ShareAsArtifactButton,
  useSharedArtifactShareControl,
} from '@canopy/ui-app/shared-artifacts';
import {
  fileUrlToAbsolutePath,
  isBrowserRenderedFile,
} from '@/lib/openFileInBrowserPanel';
import { useWorkspaceFileShareSource } from '@/lib/shared-artifacts/workspace-file-share-source';
import {
  requestShare,
  useArtifactShareHostAvailable,
} from '@/stores/shareRequestStore';

/**
 * Share on the in-app browser's bar while it shows an HTML file from this
 * worktree (CAN-8230). It shares the file as
 * saved on disk, under the same source as the file viewer's Share, so both
 * show the same audience; the dialog proposes the page's `<title>`. Any
 * other page (a web address, a file outside the worktree) has no Share.
 *
 * It is the file viewer's `ShareAsArtifactButton`, so an `index.html` below
 * its file root opens the same menu: share the folder as a site (first), whose
 * local stylesheets and scripts are inlined, or share this page alone.
 */
export function BrowserShareButton({
  snapshot,
}: {
  readonly snapshot: BrowserSessionSnapshot;
}): JSX.Element | null {
  const shareHostAvailable = useArtifactShareHostAvailable();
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
  if (source === null || source.type !== 'workspaceFile') return null;
  return (
    <ShareAsArtifactButton
      file={{
        projectId: source.projectId,
        worktreeId: source.worktreeId,
        ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
        ...(source.fileRootLocalId === undefined
          ? {}
          : { fileRootLocalId: source.fileRootLocalId }),
        relativePath: source.relativePath,
      }}
      dataTestId="browser-share"
      // An icon tile like the bar's downloads and ⋯, not a labeled button.
      placement="toolbar"
      {...(shareHostAvailable
        ? {
            onShare: (shared, title, anchor): void => {
              requestShare(
                { kind: 'artifact', source: shared, title },
                {
                  source: 'browser_preview',
                  ...(anchor === null ? {} : { anchor }),
                  ...(anchor !== null && anchor.ownerDocument !== document
                    ? { ownerDocument: anchor.ownerDocument }
                    : {}),
                },
              );
            },
          }
        : {})}
    />
  );
}
