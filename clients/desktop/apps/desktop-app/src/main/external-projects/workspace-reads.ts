import type { SidebarItem } from '@canopy/desktop-shared/types';
import { readSidebarItemsForIpc } from '../ipc/workspace-reads';

export async function readSidebarItemsViaRuntime(
  instanceId: string,
): Promise<SidebarItem[]> {
  return await readSidebarItemsForIpc(instanceId);
}
