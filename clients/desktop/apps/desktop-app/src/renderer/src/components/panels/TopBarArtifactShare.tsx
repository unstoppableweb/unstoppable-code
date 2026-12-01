import { memo, useLayoutEffect, useState, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isMcpOAuthBrowserScope } from '@canopy/execution-engine/types/browser';
import { makeWorktreePanelKey } from '@canopy/ui-app/panel-layout-store';
import {
  TopRowShareSlot,
  useTopRowShareRegistration,
} from '@canopy/ui-app/panel-contexts';
import {
  canShareFileAsArtifact,
  ShareAsArtifactButton,
} from '@canopy/ui-app/shared-artifacts';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { BrowserShareButton } from '@/components/browser/BrowserShareButton';
import { workspaceFileSourceFor } from '@/lib/files/workspace-file-source';
import {
  fileViewerSharesFile,
  requestFileViewerShare,
} from '@/lib/shared-artifacts/file-viewer-share';
import {
  useFocusedShareTarget,
  type FocusedShareTarget,
} from '@/lib/shared-artifacts/focused-share-target';
import { useWorkspaceFileShareSourceState } from '@/lib/shared-artifacts/workspace-file-share-source';
import { useWorkspaceIsReadOnly } from '@/lib/workspace-access';
import { selectBrowserSnapshot, useBrowserStore } from '@/stores/browserStore';
import { useChatTabRenderState } from '@/stores/chatStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  useShareHostAvailable,
  useShareRequestStore,
} from '@/stores/shareRequestStore';

export interface TopBarArtifactShareProps {
  readonly projectId: string;
  readonly worktreeId: string;
}

/**
 * The app's top-row Share (CAN-8222), between Open in and Launch on the
 * worktree bar and between Open in and the layout control on the Cowork bar:
 * the one labeled Share for the most recently focused file or browser tab
 * that is still visible. It keeps the file viewer's index.html menu and the
 * browser's `file:` page rules by reusing their buttons, with their test ids
 * and analytics sources.
 *
 * It stays mounted while it renders nothing, because the in-panel Shares of
 * this layout key off its presence. While the bar's Share tier is shed (a
 * narrow window), it stops hosting the layout, so the in-panel Share comes
 * back and the file always has a labeled Share.
 */
export const TopBarArtifactShare = memo(function TopBarArtifactShare({
  projectId,
  worktreeId,
}: TopBarArtifactShareProps): JSX.Element | null {
  const layoutKey = makeWorktreePanelKey(projectId, worktreeId);
  const target = useFocusedShareTarget(projectId, worktreeId);
  // Whether the bar's Share tier is shed, as the slot last measured it; it
  // outlives a target change, so a narrow bar never hosts while the next
  // target is still resolving.
  const [shed, setShed] = useState(false);
  // Set while the focused file's locator settled with no source.
  const [released, setReleased] = useState(false);
  useTopRowShareRegistration(layoutKey, !shed && !released);
  if (target === null) return null;
  const key =
    target.kind === 'file'
      ? `file:${target.fileTabId}`
      : `browser:${target.browserId}`;
  return (
    // Keyed by target, so the menu state and the anchor reset when it moves.
    <TopBarShareTarget
      key={key}
      projectId={projectId}
      worktreeId={worktreeId}
      target={target}
      onShedChange={setShed}
      onReleaseChange={setReleased}
    />
  );
});

/**
 * Closes a share panel anchored inside the top-row Share when the button
 * goes away: a click in another tab, or a click in a native page, moves the
 * target without any outside click the panel could see. A request already
 * sent still completes.
 */
function closeShareAnchoredIn(contents: HTMLElement): void {
  const { request, clearRequest } = useShareRequestStore.getState();
  const anchor = request?.anchor;
  if (request === null || anchor === undefined) return;
  if (contents.contains(anchor)) clearRequest(request.id);
}

function TopBarShareTarget({
  projectId,
  worktreeId,
  target,
  onShedChange,
  onReleaseChange,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly target: FocusedShareTarget;
  readonly onShedChange: (shed: boolean) => void;
  readonly onReleaseChange: (released: boolean) => void;
}): JSX.Element | null {
  return target.kind === 'file' ? (
    <TopBarFileShare
      projectId={projectId}
      worktreeId={worktreeId}
      fileTabId={target.fileTabId}
      onShedChange={onShedChange}
      onReleaseChange={onReleaseChange}
    />
  ) : (
    <TopBarBrowserShare
      projectId={projectId}
      worktreeId={worktreeId}
      browserId={target.browserId}
      onShedChange={onShedChange}
    />
  );
}

/** The focused file tab: the file viewer's Share, from the same locator. */
function TopBarFileShare({
  projectId,
  worktreeId,
  fileTabId,
  onShedChange,
  onReleaseChange,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly fileTabId: string;
  readonly onShedChange: (shed: boolean) => void;
  readonly onReleaseChange: (released: boolean) => void;
}): JSX.Element | null {
  const readOnly = useWorkspaceIsReadOnly();
  const shareHostAvailable = useShareHostAvailable();
  // A Branch-from destination has no checkout yet: the file viewer reads no
  // roots and offers no Share until it is git-ready, so neither does this.
  const gitPending = useProjectsStore((state) => {
    const project = state.projects.find(
      (candidate) => candidate.id === projectId,
    );
    return (
      project !== undefined &&
      project.type !== 'cowork' &&
      project.worktrees.some(
        (worktree) =>
          worktree.uuid === worktreeId && worktree.setupPhase === 'git-pending',
      )
    );
  });
  const file = useChatTabRenderState(
    { projectId, worktreeId, chatId: fileTabId },
    useShallow(({ tab }) =>
      tab?.kind === 'file'
        ? { filePath: tab.filePath ?? '', viewMode: tab.fileViewMode ?? null }
        : null,
    ),
  );
  const eligible =
    !gitPending &&
    file !== null &&
    file.filePath !== '' &&
    canShareFileAsArtifact(file.filePath) &&
    fileViewerSharesFile({
      onThisComputer: workspaceFileSourceFor(worktreeId).onThisComputer,
      readOnly,
      viewMode: file.viewMode,
    });
  // Keyed by path: a result for a path that is no longer the target is
  // dropped, and nothing renders until the locator settles.
  const { source, settled } = useWorkspaceFileShareSourceState(
    projectId,
    worktreeId,
    eligible ? file.filePath : null,
    eligible,
  );
  // A file the viewer could share whose locator settled with no source (a
  // failed root read the viewer can retry) releases the layout, so the
  // viewer's own Share comes back instead of neither showing one.
  const unresolved =
    eligible && settled && (source === null || source.type !== 'workspaceFile');
  useLayoutEffect(() => {
    if (!unresolved) return undefined;
    onReleaseChange(true);
    return (): void => {
      onReleaseChange(false);
    };
  }, [onReleaseChange, unresolved]);
  if (!eligible || source === null || source.type !== 'workspaceFile')
    return null;
  return (
    // Keyed by path too: a tab retargeted to another file
    // (`retargetFileTab`) closes a panel opened for the previous one.
    <TopRowShareSlot
      key={file.filePath}
      onShedChange={onShedChange}
      onRemove={closeShareAnchoredIn}
    >
      <ShareAsArtifactButton
        file={{
          projectId: source.projectId,
          worktreeId: source.worktreeId,
          ...(source.fileRootLocalId === undefined
            ? {}
            : { fileRootLocalId: source.fileRootLocalId }),
          relativePath: source.relativePath,
        }}
        {...(shareHostAvailable
          ? {
              onShare: (
                shared: SharedArtifactSource,
                title: string,
                anchor: HTMLElement | null,
              ): void => {
                requestFileViewerShare(shared, title, anchor);
              },
            }
          : {})}
      />
    </TopRowShareSlot>
  );
}

/** The focused browser tab: the address bar's Share, for its `file:` page. */
function TopBarBrowserShare({
  projectId,
  worktreeId,
  browserId,
  onShedChange,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly browserId: string;
  readonly onShedChange: (shed: boolean) => void;
}): JSX.Element | null {
  const snapshot = useBrowserStore((state) =>
    selectBrowserSnapshot(state, projectId, worktreeId, browserId),
  );
  // The bar's full tools: an MCP sign-in browser has no Share.
  if (snapshot === undefined || isMcpOAuthBrowserScope(projectId, worktreeId))
    return null;
  return (
    <TopRowShareSlot
      onShedChange={onShedChange}
      onRemove={closeShareAnchoredIn}
    >
      <BrowserShareButton snapshot={snapshot} />
    </TopRowShareSlot>
  );
}
