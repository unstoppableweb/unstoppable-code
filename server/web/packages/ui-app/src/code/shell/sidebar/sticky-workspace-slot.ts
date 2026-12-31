import { SIDEBAR_ROOT_SELECTOR } from './sidebar-surfaces';

export const STICKY_WORKSPACE_SLOT_SELECTOR =
  '[data-sidebar-sticky-workspace-slot]';
export const STICKY_WORKSPACE_SLOT_ROW_SELECTOR =
  '[data-sidebar-sticky-slot-workspace-id]';

export function findStickyWorkspaceSlotHost(
  workspaceRoot: HTMLElement | null,
  workspaceId: string,
): HTMLElement | null {
  const matchIn = (scope: HTMLElement | null | undefined): HTMLElement | null =>
    Array.from(
      scope?.querySelectorAll<HTMLElement>(
        STICKY_WORKSPACE_SLOT_ROW_SELECTOR,
      ) ?? [],
    ).find(
      (candidate) =>
        candidate.dataset.sidebarStickySlotWorkspaceId === workspaceId,
    ) ?? null;

  return (
    matchIn(
      workspaceRoot?.closest<HTMLElement>(
        '[data-testid="sidebar-section-code"]',
      ),
    ) ?? matchIn(workspaceRoot?.closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR))
  );
}
