import { useMemo, type JSX } from 'react';
import {
  SidebarActivityModeToggle,
  withSidebarActivitySpaceMute,
} from '@canopy/ui-app';
import {
  isSpaceNotificationMuted,
  type TitlebarIconButtonForeground,
} from '@canopy/ui-shared/components';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { useSpaceNotificationSidebarProps } from '@/hooks/useSpaceNotificationSidebarProps';
import { useDesktopSidebarActivityHost } from './desktopSidebarActivityMode';

export function DesktopSidebarActivityToggle({
  foreground = 'titlebar',
}: {
  readonly foreground?: TitlebarIconButtonForeground;
}): JSX.Element | null {
  const activity = useDesktopSidebarActivityHost(ipcCanopyClient);
  const { getWorktreeNotificationSettings } =
    useSpaceNotificationSidebarProps();
  const host = useMemo(
    () =>
      withSidebarActivitySpaceMute(
        activity,
        getWorktreeNotificationSettings
          ? (workspaceLocalId: string, spaceLocalId: string): boolean =>
              isSpaceNotificationMuted(
                getWorktreeNotificationSettings(workspaceLocalId, spaceLocalId),
              )
          : undefined,
      ),
    [activity, getWorktreeNotificationSettings],
  );
  return (
    <span
      className={
        foreground === 'titlebar' ? 'inline-flex pl-1 empty:hidden' : 'contents'
      }
    >
      <SidebarActivityModeToggle
        host={host}
        capabilities={ipcCanopyClient.capabilities}
        foreground={foreground}
      />
    </span>
  );
}
