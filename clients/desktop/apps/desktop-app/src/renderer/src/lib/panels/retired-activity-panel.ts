import type {
  ISerializedPanelNode,
  SerializablePanelLayoutFile,
} from '@canopy/protocol';
import {
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';

function nodeHoldsOnlyActivity(node: ISerializedPanelNode): boolean {
  return node.type === 'leaf'
    ? node.panels.every((panel) => panel.kind === 'activity-section')
    : node.children.every(nodeHoldsOnlyActivity);
}

export function withoutActivityOnlyPopOuts(
  file: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  if (file.poppedOut === undefined) return file;
  const poppedOut = file.poppedOut.filter(
    (entry) => !nodeHoldsOnlyActivity(entry.grid.root),
  );
  return poppedOut.length === file.poppedOut.length
    ? file
    : { ...file, poppedOut };
}

export function closeRetiredActivityPanels(worktreeKey: string): void {
  const store = usePanelLayoutStore.getState();
  for (const [layoutKey, layout] of Object.entries(store.layouts)) {
    if (
      layoutKey !== worktreeKey &&
      getAuxPanelLayoutOwnerKey(layoutKey) !== worktreeKey
    )
      continue;
    for (const [groupId, group] of Object.entries(layout.groups)) {
      const activity = group.tabs
        .filter((tab) => tab.kind === 'activity-section')
        .map((tab) => tab.panelId);
      if (activity.length > 0) store.closeTabs(layoutKey, groupId, activity);
    }
  }
}
