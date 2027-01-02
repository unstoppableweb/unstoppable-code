import { memo, type JSX } from 'react';
import {
  WorktreeTopBar as SharedWorktreeTopBar,
  type WorktreeTopBarPinnedAction,
} from '@canopy/ui-app';
import { PrStatusBar } from '@/components/github/PrStatusBar';
import { WorktreeLaunchButton } from '@/components/activity/WorktreeLaunchButton';
import { CollapsedTitlebarToggle } from '@/components/sidebar/CollapsedTitlebarToggle';
import { WorkspaceLayoutControls } from '@/components/panels/WorkspaceLayoutControls';
import { DesktopLiveShareButton } from '@/live-share/DesktopLiveShareButton';
import { OpenDropdown } from '@/components/worktree/OpenDropdown';
import { HEADER_PRIORITY } from '@canopy/ui-app/pull-requests';

export interface WorktreeTopBarProps {
  projectId: string;
  worktreeId: string;
  viewModeReady: boolean;
  pinnedActions?: readonly WorktreeTopBarPinnedAction[];
}

export const WorktreeTopBar = memo(function WorktreeTopBar({
  projectId,
  worktreeId,
  viewModeReady,
  pinnedActions,
}: WorktreeTopBarProps): JSX.Element {
  return (
    <SharedWorktreeTopBar
      leadingAccessory={<CollapsedTitlebarToggle />}
      pinnedActions={pinnedActions}
      statusContent={
        <PrStatusBar
          projectId={projectId}
          worktreeId={worktreeId}
          viewModeReady={viewModeReady}
        />
      }
      shareControl={
        <DesktopLiveShareButton projectId={projectId} worktreeId={worktreeId} />
      }
      openControl={
        <div className={HEADER_PRIORITY.openIn}>
          <OpenDropdown
            projectId={projectId}
            worktreeId={worktreeId}
            labelBreakpoint="topbar-640"
          />
        </div>
      }
      launchControl={
        <WorktreeLaunchButton projectId={projectId} worktreeId={worktreeId} />
      }
      trailingAccessory={
        <WorkspaceLayoutControls
          projectId={projectId}
          worktreeId={worktreeId}
        />
      }
    />
  );
});
