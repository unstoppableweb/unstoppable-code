import { useMemo } from 'react';
import type { SidebarSurfaceProps } from '@canopy/ui-app';
import type {
  SpaceNotificationMenuChoice,
  SpaceNotificationMenuState,
} from '@canopy/ui-shared/components';
import {
  spaceNotificationMenuStateFor,
  useSpaceNotificationStore,
} from '@/stores/spaceNotificationStore';

type SpaceNotificationSidebarProps = Pick<
  SidebarSurfaceProps,
  | 'getWorktreeNotificationSettings'
  | 'onWorktreeNotificationSettingsRequested'
  | 'onSetWorktreeNotificationLevel'
>;

/**
 * Per-space notification choices for the code worktree menus. One host-level
 * subscription feeds every row's synchronous read, so rows hold no
 * subscription of their own; a row's menu refreshes its space when it opens.
 */
export function useSpaceNotificationSidebarProps(): SpaceNotificationSidebarProps {
  const snapshot = useSpaceNotificationStore((s) => s.snapshot);
  const progress = useSpaceNotificationStore((s) => s.progress);
  return useMemo((): SpaceNotificationSidebarProps => {
    // Signed-out and guest sessions have no saved choices to show or change,
    // so their menus carry no notification group at all.
    if (!snapshot.accountKey) return {};
    return {
      getWorktreeNotificationSettings: (
        projectId,
        worktreeId,
      ): SpaceNotificationMenuState =>
        spaceNotificationMenuStateFor(
          { snapshot, progress },
          { projectId, worktreeId },
        ),
      onWorktreeNotificationSettingsRequested: (
        projectId,
        worktreeId,
      ): void => {
        void useSpaceNotificationStore
          .getState()
          .refresh({ projectId, worktreeId });
      },
      onSetWorktreeNotificationLevel: (
        projectId,
        worktreeId,
        choice: SpaceNotificationMenuChoice,
      ): void => {
        void useSpaceNotificationStore
          .getState()
          .setChoice({ projectId, worktreeId }, choice);
      },
    };
  }, [snapshot, progress]);
}
