import { isWebCoreScope } from '@/lib/chat-authority';

export interface SidebarReorderTargets {
  readonly local: (activeId: string, overId: string) => void;
  readonly cloud?: (activeId: string, overId: string) => void;
}

export function routeSidebarReorder(
  activeId: string,
  overId: string,
  targets: SidebarReorderTargets,
): void {
  const cloudActive = isWebCoreScope(activeId);
  const cloudOver = isWebCoreScope(overId);
  if (!cloudActive && !cloudOver) targets.local(activeId, overId);
  else if (cloudActive && cloudOver) targets.cloud?.(activeId, overId);
}
