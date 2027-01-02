import { memo, type JSX } from 'react';
import { useStore } from 'zustand';
import {
  ComposerNoticeStack,
  RowComputerMarker,
  WorkspaceChrome,
} from '@canopy/ui-shared/components';
import { DEFAULT_CHAT_GROUP_ID } from '@/lib/panels/panel-group-ids';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  PanelGridSurface,
  type PanelGridSurfaceProps,
} from '@/components/panels/PanelGridSurface';
import { BranchIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import { ChatStateNotices } from '@/components/chat/ChatStateNotices';
import { PageTitlebar } from '@/components/shared/PageTitlebar';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { ActivityCardToggle } from '@/components/activity/ActivityCardControl';
import {
  pairedComputerUnavailableReason,
  pairedSidebarStore,
} from './paired-computers-sidebar-store';

export const PairedWorktreePanelGrid = memo(function PairedWorktreePanelGrid({
  chatState,
  ...props
}: PanelGridSurfaceProps & {
  chatState: 'loading' | 'empty' | 'ready';
}): JSX.Element {
  const { projectId, worktreeId } = props;
  const key = makeWorktreePanelKey(projectId, worktreeId);
  const groupId = usePanelLayoutStore((state) => {
    const layout = state.layouts[key];
    return (
      layout?.maximizedGroupId ??
      layout?.viewModel.groups.find((group) => !group.collapsed)?.groupId ??
      DEFAULT_CHAT_GROUP_ID
    );
  });
  const project = pairedComputerAddress(projectId);
  const task = pairedComputerAddress(worktreeId);
  const computer = useStore(pairedSidebarStore, (state) =>
    task === null ? undefined : state.computers.get(task.deviceId),
  );
  const branch = computer?.structure?.tasks.find(
    (candidate) =>
      candidate.localId === task?.localId &&
      candidate.workspaceLocalId === project?.localId,
  )?.branch;
  const inTabs = chatState === 'ready';
  const identity = (
    <div className="flex min-w-0 max-w-64 items-center gap-1.5 fg-secondary">
      {branch !== undefined && (
        <>
          <BranchIcon size="sm" />
          <span
            data-testid="worktree-top-branch"
            className={`${REPLAY_MASK_CLASS} min-w-0 truncate fg-primary/80`}
            title={branch}
          >
            {branch}
          </span>
        </>
      )}
      {computer !== undefined && (
        <span
          data-testid="paired-worktree-top-computer"
          className="flex min-w-0 items-center gap-1 text-s"
        >
          <RowComputerMarker
            computerName={computer.name}
            unavailableReason={pairedComputerUnavailableReason(computer.status)}
            testId="paired-worktree-top-computer-marker"
          />
          <span className={`${REPLAY_BLOCK_CLASS} truncate`}>
            {computer.name}
          </span>
        </span>
      )}
    </div>
  );
  return (
    <>
      {!inTabs && (
        <>
          <PageTitlebar>{identity}</PageTitlebar>
          <div className="px-3">
            <ComposerNoticeStack data-testid="paired-task-state-notices">
              <ChatStateNotices projectId={projectId} worktreeId={worktreeId} />
            </ComposerNoticeStack>
          </div>
        </>
      )}
      {chatState !== 'loading' && (
        <WorkspaceChrome.Provider
          value={{
            groupId,
            leading: inTabs && <CollapsedTitlebarToggle />,
            toggles: (
              <>
                {inTabs && identity}
                <ActivityCardToggle
                  projectId={projectId}
                  worktreeId={worktreeId}
                />
              </>
            ),
          }}
        >
          <PanelGridSurface {...props} />
        </WorkspaceChrome.Provider>
      )}
    </>
  );
});
