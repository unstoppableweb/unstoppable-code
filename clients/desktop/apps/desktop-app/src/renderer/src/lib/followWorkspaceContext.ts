import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export function followWorkspaceContext(): () => void {
  void useWorkspaceContextStore.getState().hydrate();
  return window.api.workspaceContext.onChanged((broadcast) => {
    useWorkspaceContextStore.getState().applyBroadcast(broadcast);
  });
}
