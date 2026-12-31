import type { PanelLayoutViewModel } from '@canopy/ui-shared/panels';

export function layoutFocusedChatIds(
  viewModel: PanelLayoutViewModel,
): string[] {
  const maximized =
    viewModel.maximizedGroupId === null
      ? []
      : viewModel.groups.filter(
          (group) => group.groupId === viewModel.maximizedGroupId,
        );
  const groups = maximized.length > 0 ? maximized : viewModel.groups;
  const chatIds: string[] = [];
  for (const group of groups) {
    if (group.collapsed !== undefined) continue;
    const tab = group.tabs.find(
      (candidate) => candidate.panelId === group.activePanelId,
    );
    const chatTabId =
      tab?.kind === 'chat' ? tab.instance?.chatTabId : undefined;
    if (chatTabId) chatIds.push(chatTabId);
  }
  return chatIds;
}
