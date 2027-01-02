import {
  migratePanelLayout,
  type ISerializedPanelEntry,
  type ISerializedPanelGrid,
  type ISerializedPanelNode,
  type SerializablePanelLayoutFile,
  type SerializedPoppedPanelWindow,
} from '@canopy/protocol/panels';

export interface ForkedPanelTabBinding {
  readonly destinationTabId: string;
  readonly destinationFilePath?: string;
}

export interface ForkPanelLayoutOptions {
  readonly nextAuxWindowId?: (sourceWindowId: string) => string;
}

function remapPanel(
  panel: ISerializedPanelEntry,
  tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>,
): ISerializedPanelEntry | null {
  if (panel.kind === 'chat') {
    const sourceTabId = panel.instance?.chatTabId;
    const binding = sourceTabId ? tabBindings.get(sourceTabId) : undefined;
    if (!binding) return null;
    return {
      ...panel,
      panelId: `panel-chat-${binding.destinationTabId}`,
      instance: {
        ...panel.instance,
        chatTabId: binding.destinationTabId,
      },
    };
  }

  if (panel.kind === 'file-diff') {
    const sourceTabId = panel.instance?.fileTabId;
    const binding = sourceTabId ? tabBindings.get(sourceTabId) : undefined;
    if (!binding) return null;
    return {
      ...panel,
      panelId: `panel-file-${binding.destinationTabId}`,
      instance: {
        ...panel.instance,
        fileTabId: binding.destinationTabId,
        ...(binding.destinationFilePath
          ? { filePath: binding.destinationFilePath }
          : {}),
      },
    };
  }

  if (panel.kind === 'browser') return null;

  if (panel.kind === 'pipeline-execution') return null;

  if (panel.kind === 'subagent-chat') return null;

  if (panel.kind === 'plan' || panel.kind === 'plan-diagram') return null;

  return structuredClone(panel);
}

function remapNode(
  node: ISerializedPanelNode,
  tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>,
): ISerializedPanelNode {
  if (node.type === 'branch') {
    return {
      ...node,
      children: node.children.map((child) => remapNode(child, tabBindings)),
    };
  }

  const panelIdMap = new Map<string, string>();
  const panels = node.panels.flatMap((panel) => {
    const remapped = remapPanel(panel, tabBindings);
    if (!remapped) return [];
    panelIdMap.set(panel.panelId, remapped.panelId);
    return [remapped];
  });
  return {
    ...node,
    panels,
    activePanelId:
      (node.activePanelId ? panelIdMap.get(node.activePanelId) : undefined) ??
      panels[0]?.panelId ??
      null,
  };
}

function remapGrid(
  grid: ISerializedPanelGrid,
  tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>,
): ISerializedPanelGrid {
  return {
    ...grid,
    root: remapNode(grid.root, tabBindings),
  };
}

function nodeHasPanels(node: ISerializedPanelNode): boolean {
  return node.type === 'leaf'
    ? node.panels.length > 0
    : node.children.some(nodeHasPanels);
}

function remapPoppedOut(
  poppedOut: readonly SerializedPoppedPanelWindow[],
  tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>,
  options: ForkPanelLayoutOptions,
): SerializedPoppedPanelWindow[] {
  return poppedOut.flatMap((entry) => {
    const grid = remapGrid(entry.grid, tabBindings);
    if (!nodeHasPanels(grid.root)) return [];
    return [
      {
        ...entry,
        windowId: options.nextAuxWindowId?.(entry.windowId) ?? entry.windowId,
        grid,
      },
    ];
  });
}

export function forkPanelLayoutForTabs(
  source: unknown,
  tabBindings: ReadonlyMap<string, ForkedPanelTabBinding>,
  options: ForkPanelLayoutOptions = {},
): SerializablePanelLayoutFile | null {
  const migrated = migratePanelLayout(source);
  if (!migrated) return null;

  const { poppedOut: sourcePoppedOut, ...rest } = migrated;
  const poppedOut = sourcePoppedOut
    ? remapPoppedOut(sourcePoppedOut, tabBindings, options)
    : [];
  return {
    ...rest,
    grid: remapGrid(migrated.grid, tabBindings),
    ...(poppedOut.length > 0 ? { poppedOut } : {}),
  };
}
