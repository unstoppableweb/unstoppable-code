import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

/**
 * Hydrate this renderer's Personal/organization context store once, then
 * mirror every main-process broadcast so all windows agree (CAN-2952).
 *
 * Each BrowserWindow has its own store instance, so every window that reads
 * the context must call this. The Orchestrator window did not, and the plugin
 * picker there waited forever for a context that never hydrated.
 */
export function followWorkspaceContext(): () => void {
  void useWorkspaceContextStore.getState().hydrate();
  return window.api.workspaceContext.onChanged((broadcast) => {
    useWorkspaceContextStore.getState().applyBroadcast(broadcast);
  });
}
