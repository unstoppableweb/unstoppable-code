'use client';

/**
 * 'file-explorer' — the web File Explorer panel: a standalone, worktree-
 * singleton file tree, mirroring the desktop panel that took Files out of the
 * activity rail.
 *
 * Web scope is deliberately narrower than the desktop's recursive
 * `FilesTreeTab`: the shared FLAT {@link FilesTab} (root switcher, breadcrumb,
 * one directory's listing), with filename search and file actions.
 *
 * The transport state machine is {@link useRemoteControlFileTree}, shared with the
 * activity rail's Files tab. This host gates that machine on LIVE visibility.
 * The grid mounts every tab of a group and merely flags which one is shown, so
 * a File Explorer parked in an inactive tab stays mounted: left unconditionally
 * `enabled` it would keep issuing `portal.file.directory` for a pane nobody is
 * looking at, and the hook answers a sleeping sandbox with an automatic
 * `wake: true` retry — waking, and billing, a dormant sandbox the user never
 * opened. Gating on visibility also keeps the single-host rule intact: a grid
 * Activity pane hides its rail tabs, so at most one visible host drives
 * `portal.file.directory` per layout.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useCanopyClient, useFileViewerStoreApi } from '@canopy/app-state';
import {
  classifyCloudFileRootId,
  cloudSandboxWorkspacePath,
} from '@canopy/protocol/cloud-session';
import { FilesTab } from '@canopy/ui-app';
import { usePanelHostState } from '@canopy/ui-app/panel-contexts';
import type {
  RemoteControlCodeViewerSelection,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';
import { renderRemoteControlFilesStatus } from '../remote-control-files-status';
import { useRemoteControlFileTree } from '../use-remote-control-file-tree';
import { useShowWorktreeFiles } from './worktree-files-shown';
import type { RemoteControlPanelProps } from '../remote-control-panel-stub';
import type { RemoteControlSidebarTarget } from '../remote-control-target-types';
import type { RemoteControlSessionShellState } from '../remote-control-types';
import { selectRemoteControlFileMention } from '@/lib/canopy-client/composer-editor';
import { useBrandOptional } from '@/components/brand-provider';
import { ErrorBanner } from '@canopy/ui-shared/components';

export interface RemoteControlFileExplorerPanelProps {
  readonly state: RemoteControlSessionShellState;
  readonly target: Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>;
  readonly commandsDisabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly onOpenCode: (selection: RemoteControlCodeViewerSelection) => void;
  readonly onFilesRenamed?: (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
    moved: ReadonlySet<string>,
  ) => void;
  /**
   * Whether this panel is the SHOWN tab of a visible, expanded group — the
   * grid's `isVisible`, passed straight through as the file-tree host's
   * `enabled`.
   *
   * Deliberately LIVE, not a sticky latch like the registry's `LazyChatPane`:
   * hiding the panel must STOP its directory requests, not merely defer the
   * first one. Deliberately `isVisible` and not `isActive`: `isActive` is true
   * only for the active tab of the layout's ACTIVE group, so a split layout
   * showing the file tree beside the chat the user is typing in would wrongly
   * go quiet.
   */
  readonly isVisible: boolean;
  /** Snapshot hydration still in flight; the listing shows a placeholder. */
  readonly hydrating?: boolean;
  /** The worktree's selected chat; narrows `deliverables/` to its folder. */
  readonly selectedChatId?: string;
}

export function RemoteControlFileExplorerPanel({
  state,
  target,
  commandsDisabled,
  onSendCommand,
  onOpenCode,
  onFilesRenamed,
  isVisible: panelVisible,
  hydrating = false,
  selectedChatId,
}: RemoteControlFileExplorerPanelProps): JSX.Element {
  // Covered by a center overlay counts as hidden, as on desktop: the tree
  // stops reading and the worktree's Explorer stops counting as shown
  // (CAN-10273).
  const hostVisible = usePanelHostState().visible !== false;
  const isVisible = panelVisible && hostVisible;
  const client = useCanopyClient();
  const brand = useBrandOptional();
  const fileViewerStore = useFileViewerStoreApi();
  // A renamed file or folder takes its open files along, unsaved edits and
  // all; the host then points their views and tabs there (CAN-6507).
  const followRename = (
    from: RemoteControlFileReadPayload,
    toRelativePath: string,
  ): void => {
    const moved = fileViewerStore.getState().renamePath(from, toRelativePath);
    if (moved.size > 0) onFilesRenamed?.(from, toRelativePath, moved);
  };
  useShowWorktreeFiles(
    target.workspaceLocalId,
    target.worktreeLocalId,
    isVisible,
  );
  const fileTree = useRemoteControlFileTree({
    client,
    enabled: isVisible,
    state,
    target,
    commandsDisabled,
    onSendCommand,
    selectedChatId,
    onRenamed: followRename,
  });
  const sandboxRoot =
    fileTree.fileRootLocalId !== undefined &&
    classifyCloudFileRootId(fileTree.fileRootLocalId)?.kind === 'sandbox';
  const remoteRoot =
    fileTree.fileRootLocalId !== undefined &&
    classifyCloudFileRootId(fileTree.fileRootLocalId) === null;
  const mentionScope = JSON.stringify([
    target.workspaceLocalId,
    target.worktreeLocalId,
    selectedChatId,
    fileTree.fileRootLocalId,
    commandsDisabled,
    isVisible,
  ]);
  const [mentionFailure, setMentionFailure] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const mentionError =
    mentionFailure?.scope === mentionScope ? mentionFailure.message : null;
  const mentionGeneration = useRef(0);
  useLayoutEffect(() => {
    return (): void => {
      mentionGeneration.current += 1;
    };
  }, [
    target.workspaceLocalId,
    target.worktreeLocalId,
    selectedChatId,
    fileTree.fileRootLocalId,
    commandsDisabled,
    isVisible,
  ]);
  const onMentionInChat = useCallback(
    (relativePath: string): void => {
      // A repository root's path sits under its mount (CAN-6093 A2).
      const workspacePath = cloudSandboxWorkspacePath(
        fileTree.fileRootLocalId ?? '',
        relativePath,
      );
      if (
        selectedChatId === undefined ||
        workspacePath.startsWith('deliverables/.by-id/')
      )
        return;
      if (!sandboxRoot) {
        const repoId = fileTree.fileRootLocalId;
        if (!remoteRoot || !repoId || commandsDisabled || !isVisible) return;
        const generation = mentionGeneration.current;
        setMentionFailure(null);
        void selectRemoteControlFileMention({
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
          selector: { repoId, relativePath, kind: 'file' },
          sendCommand: onSendCommand,
        })
          .then((file): void => {
            if (generation !== mentionGeneration.current) return;
            document.dispatchEvent(
              new CustomEvent('canopy:insert-file-reference', {
                detail: {
                  displayPath: file.relativePath || file.repoName,
                  referenceId: file.referenceId,
                  repoName: file.repoName,
                  kind: file.kind,
                  chatId: selectedChatId,
                },
              }),
            );
          })
          .catch((error: unknown): void => {
            if (generation !== mentionGeneration.current) return;
            setMentionFailure({
              scope: mentionScope,
              message:
                error instanceof Error
                  ? error.message
                  : 'Could not select this file. Try again.',
            });
          });
        return;
      }
      document.dispatchEvent(
        new CustomEvent('canopy:insert-file-reference', {
          detail: {
            displayPath: workspacePath,
            absolutePath: workspacePath,
            kind: 'sandbox-file',
            chatId: selectedChatId,
          },
        }),
      );
    },
    [
      selectedChatId,
      sandboxRoot,
      remoteRoot,
      fileTree.fileRootLocalId,
      commandsDisabled,
      isVisible,
      target.workspaceLocalId,
      target.worktreeLocalId,
      onSendCommand,
      mentionScope,
    ],
  );
  const { emptyState, statusBar } = renderRemoteControlFilesStatus(fileTree);
  const entries = fileTree.entries;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="remote-control-file-explorer-panel"
    >
      <div className="px-3 py-2 empty:hidden">
        <ErrorBanner
          errorSource="portal-file-explorer-panel-mention"
          className=""
          error={mentionError}
        />
      </div>
      <FilesTab
        key={fileTree.interactionKey}
        mutations={commandsDisabled ? undefined : fileTree.mutations}
        canMutatePath={fileTree.canMutatePath}
        onReload={commandsDisabled ? undefined : fileTree.onReload}
        reloading={fileTree.reloading}
        onMentionInChat={
          (sandboxRoot || remoteRoot) &&
          selectedChatId !== undefined &&
          !commandsDisabled
            ? onMentionInChat
            : undefined
        }
        canMentionPath={(path: string): boolean =>
          !cloudSandboxWorkspacePath(
            fileTree.fileRootLocalId ?? '',
            path,
          ).startsWith('deliverables/.by-id/')
        }
        search={
          sandboxRoot && !commandsDisabled
            ? {
                index: fileTree.index,
                loading: fileTree.indexLoading,
                ...(fileTree.indexError === null
                  ? {}
                  : { error: fileTree.indexError }),
                onEnsureIndex: fileTree.onEnsureIndex,
              }
            : undefined
        }
        entries={entries ?? []}
        // Same rule the activity rail applies: recovery content replaces the
        // loading placeholder, otherwise a listing we have not received yet
        // is still in flight.
        loading={
          emptyState === undefined &&
          statusBar === undefined &&
          (hydrating ||
            (fileTree.cacheKey !== undefined && entries === undefined))
        }
        onOpenDirectory={
          commandsDisabled ? undefined : fileTree.onListDirectory
        }
        onDownloadFile={fileTree.onDownloadFile}
        {...(fileTree.downloadError === null
          ? {}
          : { downloadError: fileTree.downloadError })}
        workspaceLocalId={target.workspaceLocalId}
        worktreeLocalId={target.worktreeLocalId}
        fileRootLocalId={fileTree.fileRootLocalId}
        roots={fileTree.fileRoots}
        activeRootLocalId={fileTree.activeRootLocalId}
        onSelectRoot={fileTree.onSelectFileRoot}
        appManagedRootsLabel={brand?.displayName}
        currentDir={fileTree.relativeDir}
        emptyState={emptyState}
        statusBar={statusBar}
        downloadNotice={fileTree.downloadNotice ?? undefined}
        truncated={
          fileTree.cacheKey !== undefined &&
          state.fileTreeTruncated?.[fileTree.cacheKey] === true
        }
        onSelectFile={onOpenCode}
        dataTestId="files-tree-tab"
        rowDataTestId="files-tree-row"
        folderRowDataTestId="files-tree-folder"
      />
    </div>
  );
}
