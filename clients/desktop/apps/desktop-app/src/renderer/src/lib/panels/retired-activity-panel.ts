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

/**
 * Activity is the card in the chat, in Minimal and Advanced alike, so a
 * layout holds no stacked Activity panel. `file` without the pop-out windows
 * that hold nothing but the Activity panel, so none reopens empty once its
 * tab is closed. Other windows keep theirs until
 * {@link closeRetiredActivityPanels} runs.
 */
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

/**
 * Closes the Activity panel tabs a loaded layout and its pop-out windows
 * hold, as closing them by hand does: a group left empty goes, and the chat
 * takes its width. Run before the layout is saved, so a layout an older build
 * saved loses the tab the next time it is written.
 */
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
