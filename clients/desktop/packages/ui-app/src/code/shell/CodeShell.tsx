'use client';

import { useEffect, useState, type JSX, type ReactNode } from 'react';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { Surface, Button } from '@canopy/ui-shared/components';
import { ChatPanel } from '../ChatPanel';
import type { FileEditorSlot } from '../file/FileViewer';
import { FindableFileViewer } from '../../find/FindableFileViewer';
import { ActivityPanel } from '../activity/ActivityPanel';
import { WorktreeSidebar, type WorktreeSidebarProps } from './WorktreeSidebar';

export interface CodeShellTestId {
  readonly id: string;
  readonly aliases?: readonly string[];
}

export interface CodeShellTestIds {
  readonly shell?: CodeShellTestId;
  readonly header?: CodeShellTestId;
  readonly topStatus?: CodeShellTestId;
  readonly leftPanel?: CodeShellTestId;
  readonly center?: CodeShellTestId;
  readonly rightPanel?: CodeShellTestId;
  readonly bottomStatus?: CodeShellTestId;
}

export interface CodeShellRegions {
  readonly leftPanel: ReactNode;
  readonly worktreeTopBar: ReactNode;
  readonly center: ReactNode;
  readonly rightPanel: ReactNode;
  readonly touchTargetClassName: string;
}

export interface CodeShellProps {
  readonly selectedWorkspaceLocalId?: string;
  readonly selectedWorktreeLocalId?: string;
  readonly chatId?: string;
  readonly onSelectWorktree: (
    workspaceLocalId: string,
    worktreeLocalId: string,
  ) => void;
  readonly onAddWorktree?: WorktreeSidebarProps['onAddWorktree'];
  readonly onSend?: (text: string) => void;
  readonly onStop?: () => void;
  readonly providerType?: string;
  readonly chatEmptyState?: ReactNode;
  readonly renderEditor?: (slot: FileEditorSlot) => ReactNode;
  readonly onOpenRelativePath?: (path: string) => void;
  readonly resolveAssetSrc?: (src: string) => string;
  readonly buildFileRequest?: (
    filePath: string,
  ) => RemoteControlFileReadPayload | null;
  readonly onRevertFile?: (filePath: string) => void;
  readonly fileTreeRootKey?: string;
  readonly onOpenFile?: (name: string) => void;
  readonly onOpenDirectory?: (name: string) => void;
  readonly appIcon?: ReactNode;
  readonly header?: ReactNode;
  readonly topStatus?: ReactNode;
  readonly bottomStatus?: ReactNode;
  readonly worktreeTopBar?: ReactNode;
  readonly centerContent?: ReactNode;
  readonly leftPanelContent?: ReactNode;
  readonly rightPanelContent?: ReactNode;
  readonly sidebarNavigationExtension?: ReactNode;
  readonly workspaceActions?: ReactNode;
  readonly onAddWorkspace?: () => void;
  readonly onCreateTask?: () => void;
  readonly touchTargets?: boolean;
  readonly renderResponsiveShell?: (regions: CodeShellRegions) => ReactNode;
  readonly testIds?: CodeShellTestIds;
  readonly leftPanelWidth?: string;
  readonly rightPanelWidth?: string;
}

export function CodeShell({
  selectedWorkspaceLocalId,
  selectedWorktreeLocalId,
  chatId,
  onSelectWorktree,
  onAddWorktree,
  onSend,
  onStop,
  providerType,
  chatEmptyState,
  renderEditor,
  onOpenRelativePath,
  resolveAssetSrc,
  buildFileRequest,
  onRevertFile,
  fileTreeRootKey,
  onOpenFile,
  onOpenDirectory,
  appIcon,
  header,
  topStatus,
  bottomStatus,
  worktreeTopBar,
  centerContent,
  leftPanelContent,
  rightPanelContent,
  sidebarNavigationExtension,
  workspaceActions,
  onAddWorkspace,
  onCreateTask,
  touchTargets = false,
  renderResponsiveShell,
  testIds,
  leftPanelWidth = '16rem',
  rightPanelWidth = '20rem',
}: CodeShellProps): JSX.Element {
  const [openFile, setOpenFile] = useState<RemoteControlFileReadPayload | null>(
    null,
  );

  useEffect(() => {
    setOpenFile(null);
  }, [selectedWorkspaceLocalId, selectedWorktreeLocalId]);

  const handleSelectFile = (filePath: string): void => {
    if (!selectedWorkspaceLocalId || !selectedWorktreeLocalId) {
      return;
    }
    const request = buildFileRequest
      ? buildFileRequest(filePath)
      : {
          projectId: selectedWorkspaceLocalId,
          worktreeId: selectedWorktreeLocalId,
          relativePath: filePath,
        };
    if (request) {
      setOpenFile(request);
    }
  };

  let defaultCenter: ReactNode;
  if (!selectedWorktreeLocalId) {
    defaultCenter = (
      <div
        className="flex h-full items-center justify-center px-6 text-s fg-secondary"
        data-testid="code-shell-empty"
      >
        Select a worktree to start.
      </div>
    );
  } else if (openFile) {
    defaultCenter = (
      <div
        className="flex h-full min-h-0 flex-col"
        data-testid="code-shell-file"
      >
        <Surface variant="section" boundary="bottom">
          <div className="flex items-center gap-2 px-3 py-1.5">
            <Button
              variant="ghost"
              size="compact"
              onClick={(): void => setOpenFile(null)}
              data-testid="code-shell-file-back"
            >
              ← Back to chat
            </Button>
          </div>
        </Surface>
        <FindableFileViewer
          findScope={{ key: openFile.relativePath }}
          request={openFile}
          renderEditor={renderEditor}
          onOpenRelativePath={onOpenRelativePath}
          resolveAssetSrc={resolveAssetSrc}
        />
      </div>
    );
  } else if (chatId) {
    defaultCenter = (
      <ChatPanel
        key={`${selectedWorkspaceLocalId ?? ''}:${selectedWorktreeLocalId ?? ''}:${chatId}`}
        chatId={chatId}
        findScope={{ title: 'Chat' }}
        onSend={
          onSend
            ? (text): void => {
                onSend(text);
              }
            : undefined
        }
        onStop={onStop}
        providerType={providerType}
        appIcon={appIcon}
        emptyState={chatEmptyState}
      />
    );
  } else {
    defaultCenter = (
      <div
        className="flex h-full items-center justify-center px-6 text-s fg-secondary"
        data-testid="code-shell-no-chat"
      >
        No chat for this worktree.
      </div>
    );
  }

  const testIdProps = (
    key: keyof CodeShellTestIds,
    fallback: string,
  ): Record<string, string> => {
    const value = testIds?.[key];
    return {
      'data-testid': value?.id ?? fallback,
      ...(value?.aliases?.length
        ? { 'data-testid-aliases': value.aliases.join(' ') }
        : {}),
    };
  };
  const defaultLeftPanel = (
    <Surface
      variant="section"
      boundary="right"
      className="shrink-0"
      paneWidth={leftPanelWidth}
      {...testIdProps('leftPanel', 'code-shell-left-panel')}
    >
      <WorktreeSidebar
        selectedWorktreeLocalId={selectedWorktreeLocalId}
        onSelectWorktree={onSelectWorktree}
        onAddWorktree={onAddWorktree}
        navigationExtension={sidebarNavigationExtension}
        workspaceActions={workspaceActions}
        onAddWorkspace={onAddWorkspace}
        onCreateTask={onCreateTask}
        touchTargets={touchTargets}
      />
    </Surface>
  );
  const leftPanel =
    leftPanelContent === undefined ? (
      defaultLeftPanel
    ) : leftPanelContent === null || leftPanelContent === false ? null : (
      <Surface
        variant="section"
        boundary="right"
        className="shrink-0"
        paneWidth={leftPanelWidth}
        {...testIdProps('leftPanel', 'code-shell-left-panel')}
      >
        {leftPanelContent}
      </Surface>
    );
  const center = (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      {...testIdProps('center', 'code-shell-center')}
    >
      {centerContent === undefined ? defaultCenter : centerContent}
    </div>
  );
  const defaultRightPanel =
    selectedWorkspaceLocalId && selectedWorktreeLocalId ? (
      <Surface
        variant="section"
        boundary="left"
        className="shrink-0"
        paneWidth={rightPanelWidth}
        {...testIdProps('rightPanel', 'code-shell-right-panel')}
      >
        <ActivityPanel
          workspaceLocalId={selectedWorkspaceLocalId}
          worktreeLocalId={selectedWorktreeLocalId}
          onSelectFile={handleSelectFile}
          onRevertFile={onRevertFile}
          fileTreeRootKey={fileTreeRootKey}
          onOpenFile={onOpenFile}
          onOpenDirectory={onOpenDirectory}
        />
      </Surface>
    ) : null;
  const rightPanel =
    rightPanelContent === undefined ? (
      defaultRightPanel
    ) : rightPanelContent === null || rightPanelContent === false ? null : (
      <Surface
        variant="section"
        boundary="left"
        className="shrink-0"
        paneWidth={rightPanelWidth}
        {...testIdProps('rightPanel', 'code-shell-right-panel')}
      >
        {rightPanelContent}
      </Surface>
    );
  const resolvedWorktreeTopBar =
    selectedWorkspaceLocalId && selectedWorktreeLocalId
      ? (worktreeTopBar ?? null)
      : null;
  const regions: CodeShellRegions = {
    leftPanel,
    worktreeTopBar: resolvedWorktreeTopBar,
    center,
    rightPanel,
    touchTargetClassName: 'min-h-11 min-w-11',
  };

  return (
    <Surface
      variant="app-pane"
      extent="parent"
      className="flex min-h-0 flex-col overflow-hidden"
      {...testIdProps('shell', 'code-shell')}
    >
      {header && (
        <div {...testIdProps('header', 'code-shell-header')}>{header}</div>
      )}
      {topStatus && (
        <div {...testIdProps('topStatus', 'code-shell-top-status')}>
          {topStatus}
        </div>
      )}
      {renderResponsiveShell ? (
        renderResponsiveShell(regions)
      ) : (
        <div className="flex min-h-0 flex-1">
          {leftPanel}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {resolvedWorktreeTopBar}
            <div className="flex min-h-0 min-w-0 flex-1">
              {center}
              {rightPanel}
            </div>
          </div>
        </div>
      )}
      {bottomStatus && (
        <div {...testIdProps('bottomStatus', 'code-shell-bottom-status')}>
          {bottomStatus}
        </div>
      )}
    </Surface>
  );
}
