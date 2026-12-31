import type { SidebarItem } from '@canopy/desktop-shared/types';
import {
  readSidebarItemsForIpc,
  type WorkspaceReadIpcOptions,
} from '../ipc/workspace-reads';

/**
 * Read the sidebar workspace list for external-project discovery, invite and
 * registration through `core.workspace.list` on the desktop runtime
 * dispatcher (B9 seam). It delegates to the shared IPC helper, so these
 * callers get the same caller descriptor and error mapping as every other
 * workspace-list read.
 *
 * Which owner serves the read is the dispatcher's decision, not this
 * helper's: `queryWorkspaceListForLegacyIpc` runs inside a legacy projection
 * context, so `readWorkspaceListInDaemon` answers it in process on every host
 * even though canonical `core.workspace.list` routes to core-daemon via W5 on
 * macOS, Linux, and Windows. It moves off the in-process path only once legacy
 * sidebar projections are retired or rebuilt from canonical results. This
 * helper only replaces the direct `readAllSidebarItems()` disk reads.
 *
 * Throws `canopyUnavailableError()` when no runtime is accepting. Each caller
 * chooses: invite treats it as "no attached folders", while discovery and
 * registration let it reach the IPC caller, because guessing the workspace
 * list would offer or register duplicate projects.
 */
export async function readSidebarItemsViaRuntime(
  instanceId: string,
  options?: WorkspaceReadIpcOptions,
): Promise<SidebarItem[]> {
  return await readSidebarItemsForIpc(instanceId, options);
}
