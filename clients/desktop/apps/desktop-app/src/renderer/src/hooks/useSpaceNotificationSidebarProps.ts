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

export function useSpaceNotificationSidebarProps(): SpaceNotificationSidebarProps {
  const snapshot = useSpaceNotificationStore((s) => s.snapshot);
  const progress = useSpaceNotificationStore((s) => s.progress);
  return useMemo((): SpaceNotificationSidebarProps => {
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
