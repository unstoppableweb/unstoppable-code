export interface SidebarSectionInteraction {
  readonly revealSettling: boolean;
  readonly focusPending: boolean;
}

export function sidebarSectionAtRest(
  interaction: SidebarSectionInteraction,
): boolean {
  return !interaction.revealSettling && !interaction.focusPending;
}
