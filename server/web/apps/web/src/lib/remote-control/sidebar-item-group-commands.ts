import type { CanopyClient, CommandMap, CommandName } from '@canopy/app-core';

type SidebarItemGroupCommand = Extract<
  CommandName,
  `sidebar.itemGroups.${string}`
>;

/** Dispatch through the selected owner adapter; the Portal UI retains only display optimism. */
export function executeRemoteControlSidebarItemGroupCommand<
  K extends SidebarItemGroupCommand,
>(
  owner: CanopyClient,
  name: K,
  args: CommandMap[K]['args'],
): Promise<CommandMap[K]['result']> {
  return owner.command(name, args);
}
