export interface SidebarNavItemActivation {
  readonly active?: boolean;
  readonly onSelect?: () => void;
  readonly onReturnToRoot?: (attention: boolean) => void;
}

export function activateSidebarNavItem(
  activation: SidebarNavItemActivation,
  attention = false,
): void {
  if (activation.active === true && activation.onReturnToRoot) {
    activation.onReturnToRoot(attention);
    return;
  }
  activation.onSelect?.();
}
