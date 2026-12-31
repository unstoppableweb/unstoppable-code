import type {
  PanelLayoutViewModel,
  PanelTabModel,
} from '@canopy/ui-shared/panels';

export type IsPanelTabHidden = (tab: Pick<PanelTabModel, 'kind'>) => boolean;

export function savedTabIndex(
  tabs: readonly Pick<PanelTabModel, 'kind' | 'panelId'>[],
  movedPanelId: string,
  shownIndex: number,
  isTabHidden: IsPanelTabHidden | undefined,
): number {
  if (isTabHidden === undefined) return shownIndex;
  const others = tabs.filter((tab) => tab.panelId !== movedPanelId);
  const shown = others.filter((tab) => !isTabHidden(tab));
  if (shown.length === others.length) return shownIndex;
  const next = shown[Math.max(0, Math.trunc(shownIndex))];
  if (next !== undefined) return others.indexOf(next);
  const last = shown[shown.length - 1];
  return last === undefined ? others.length : others.indexOf(last) + 1;
}

export function shownPanelLayout(
  layout: PanelLayoutViewModel,
  isTabHidden: IsPanelTabHidden | undefined,
): PanelLayoutViewModel {
  if (
    isTabHidden === undefined ||
    !layout.groups.some((group) => group.tabs.some(isTabHidden))
  )
    return layout;
  const groups = layout.groups.map((group) => {
    const tabs = group.tabs.filter((tab) => !isTabHidden(tab));
    const activeHidden =
      group.activePanelId !== null &&
      !tabs.some((tab) => tab.panelId === group.activePanelId);
    return {
      ...group,
      tabs,
      activePanelId: activeHidden
        ? (tabs[0]?.panelId ?? null)
        : group.activePanelId,
    };
  });
  return {
    ...layout,
    groups,
    activeGroupId: shownActiveGroupId(layout, groups),
  };
}

function shownActiveGroupId(
  { activeGroupId, maximizedGroupId, groups: saved }: PanelLayoutViewModel,
  groups: PanelLayoutViewModel['groups'],
): string | null {
  const emptied = groups.some(
    (group, index) =>
      group.groupId === activeGroupId &&
      group.tabs.length === 0 &&
      saved[index].tabs.length > 0,
  );
  if (!emptied) return activeGroupId;
  const shown = groups.filter(
    (group) =>
      group.tabs.length > 0 &&
      group.collapsed === undefined &&
      (maximizedGroupId === null || maximizedGroupId === group.groupId),
  );
  const next =
    shown.find((group) => group.tabs.some((tab) => tab.kind === 'chat')) ??
    shown[0];
  return next?.groupId ?? activeGroupId;
}
