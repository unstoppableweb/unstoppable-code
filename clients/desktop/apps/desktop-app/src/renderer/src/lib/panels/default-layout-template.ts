import {
  PANEL_LAYOUT_FILE_VERSION,
  type ISerializedPanelEntry,
  type ISerializedPanelLeafNode,
  type ISerializedPanelNode,
  type PanelCollapsedState,
  type PanelKind,
  type SerializablePanelLayoutFile,
} from '@canopy/protocol';
import { DEFAULT_CHAT_GROUP_ID } from './panel-group-ids';
import type { ChatTabPanelSeed } from './chat-panel-binding';

const INSTANCE_BOUND_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>([
  'chat',
  'file-diff',
  'browser',
  'pipeline-execution',
  'subagent-chat',
  'plan',
  'plan-diagram',
  'chat-visuals',
  'mod-pane',
  'bot-work',
]);

function isWorktreeBoundPanel(panel: ISerializedPanelEntry): boolean {
  return INSTANCE_BOUND_KINDS.has(panel.kind);
}

interface TemplatizeContext {
  preferredTerminalPlaceholderPanelId: string | null;
  terminalPlaceholderRetained: boolean;
}

function collectLeaves(
  node: ISerializedPanelNode,
  out: ISerializedPanelLeafNode[],
): void {
  if (node.type === 'leaf') {
    out.push(node);
    return;
  }
  for (const child of node.children) {
    collectLeaves(child, out);
  }
}

interface ChatHostMapping {
  templateHostGroupId: string | null;
  capturedChatGroupId: string | null;
}

function isUnboundTerminal(panel: ISerializedPanelEntry): boolean {
  return (
    panel.kind === 'terminal' &&
    (typeof panel.instance?.terminalId !== 'string' ||
      panel.instance.terminalId.trim().length === 0)
  );
}

function findChatHostMapping(root: ISerializedPanelNode): ChatHostMapping {
  const leaves: ISerializedPanelLeafNode[] = [];
  collectLeaves(root, leaves);
  const withChat = leaves.find((leaf) =>
    leaf.panels.some((panel) => panel.kind === 'chat'),
  );
  const existingChatGroup = leaves.find(
    (leaf) => leaf.groupId === DEFAULT_CHAT_GROUP_ID,
  );
  if (
    withChat !== undefined &&
    withChat.groupId !== DEFAULT_CHAT_GROUP_ID &&
    existingChatGroup !== undefined
  ) {
    return {
      templateHostGroupId: DEFAULT_CHAT_GROUP_ID,
      capturedChatGroupId: withChat.groupId,
    };
  }
  if (withChat !== undefined) {
    return {
      templateHostGroupId: withChat.groupId,
      capturedChatGroupId: withChat.groupId,
    };
  }
  return {
    templateHostGroupId:
      existingChatGroup !== undefined ? existingChatGroup.groupId : null,
    capturedChatGroupId: null,
  };
}

function recomputeActivePanelId(
  panels: readonly ISerializedPanelEntry[],
  previous: string | null,
): string | null {
  if (previous !== null && panels.some((p) => p.panelId === previous)) {
    return previous;
  }
  return panels[0]?.panelId ?? null;
}

function userOwnedCollapse(
  collapsed: PanelCollapsedState | undefined,
): Pick<ISerializedPanelLeafNode, 'collapsed'> | Record<string, never> {
  if (collapsed === undefined) {
    return {};
  }
  const { auto, ...userOwned } = collapsed;
  void auto;
  return { collapsed: userOwned };
}

function templatizeLeaf(
  leaf: ISerializedPanelLeafNode,
  chatHostGroupId: string | null,
  context: TemplatizeContext,
): ISerializedPanelLeafNode {
  const panels = leaf.panels.flatMap((panel): ISerializedPanelEntry[] => {
    if (isWorktreeBoundPanel(panel)) {
      return [];
    }
    if (panel.kind !== 'terminal') {
      return [panel];
    }
    if (context.terminalPlaceholderRetained) {
      return [];
    }
    if (
      context.preferredTerminalPlaceholderPanelId !== null &&
      panel.panelId !== context.preferredTerminalPlaceholderPanelId
    ) {
      return [];
    }
    context.terminalPlaceholderRetained = true;
    const placeholder = { ...panel };
    delete placeholder.instance;
    return [placeholder];
  });
  const groupId =
    chatHostGroupId !== null && leaf.groupId === chatHostGroupId
      ? DEFAULT_CHAT_GROUP_ID
      : leaf.groupId;
  return {
    ...leaf,
    groupId,
    panels,
    activePanelId: recomputeActivePanelId(panels, leaf.activePanelId),
    ...userOwnedCollapse(leaf.collapsed),
  };
}

function templatizeNode(
  node: ISerializedPanelNode,
  chatHostGroupId: string | null,
  context: TemplatizeContext,
): ISerializedPanelNode {
  if (node.type === 'leaf') {
    return templatizeLeaf(node, chatHostGroupId, context);
  }
  return {
    ...node,
    children: node.children.map((child) =>
      templatizeNode(child, chatHostGroupId, context),
    ),
  };
}

function findUnboundTerminalPanelId(root: ISerializedPanelNode): string | null {
  const leaves: ISerializedPanelLeafNode[] = [];
  collectLeaves(root, leaves);
  for (const leaf of leaves) {
    const placeholder = leaf.panels.find(isUnboundTerminal);
    if (placeholder !== undefined) {
      return placeholder.panelId;
    }
  }
  return null;
}

function findLeafByGroupId(
  root: ISerializedPanelNode,
  groupId: string,
): ISerializedPanelLeafNode | undefined {
  const leaves: ISerializedPanelLeafNode[] = [];
  collectLeaves(root, leaves);
  return leaves.find((leaf) => leaf.groupId === groupId);
}

export function templateHasChatHost(
  template: SerializablePanelLayoutFile,
): boolean {
  const leaves: ISerializedPanelLeafNode[] = [];
  collectLeaves(template.grid.root, leaves);
  return leaves.some((leaf) => leaf.groupId === DEFAULT_CHAT_GROUP_ID);
}

export function templatizeLayoutForDefault(
  file: SerializablePanelLayoutFile,
): SerializablePanelLayoutFile {
  const { templateHostGroupId, capturedChatGroupId } = findChatHostMapping(
    file.grid.root,
  );
  const context: TemplatizeContext = {
    preferredTerminalPlaceholderPanelId: findUnboundTerminalPanelId(
      file.grid.root,
    ),
    terminalPlaceholderRetained: false,
  };
  const root = templatizeNode(file.grid.root, templateHostGroupId, context);
  const activeGroupIdRemapSource =
    capturedChatGroupId !== null &&
    capturedChatGroupId !== templateHostGroupId &&
    findLeafByGroupId(root, capturedChatGroupId)?.panels.length === 0
      ? capturedChatGroupId
      : null;
  const remap = (id: string): string =>
    (templateHostGroupId !== null && id === templateHostGroupId) ||
    (activeGroupIdRemapSource !== null && id === activeGroupIdRemapSource)
      ? DEFAULT_CHAT_GROUP_ID
      : id;
  return {
    version: PANEL_LAYOUT_FILE_VERSION,
    grid: {
      ...file.grid,
      root,
    },
    activeGroupId: remap(file.activeGroupId),
    mostRecentActiveGroupIds: file.mostRecentActiveGroupIds.map(remap),
  };
}

function applyLeaf(
  leaf: ISerializedPanelLeafNode,
  chatSeed: ChatTabPanelSeed | null,
): ISerializedPanelLeafNode {
  if (leaf.groupId !== DEFAULT_CHAT_GROUP_ID || chatSeed === null) {
    return leaf;
  }
  const chatEntry: ISerializedPanelEntry = {
    panelId: chatSeed.panelId,
    kind: chatSeed.kind,
    title: chatSeed.title,
    instance: chatSeed.instance,
  };
  const panels: ISerializedPanelEntry[] = [
    ...leaf.panels.filter((panel) => panel.panelId !== chatEntry.panelId),
    chatEntry,
  ];
  return { ...leaf, panels, activePanelId: chatEntry.panelId };
}

function applyNode(
  node: ISerializedPanelNode,
  chatSeed: ChatTabPanelSeed | null,
): ISerializedPanelNode {
  if (node.type === 'leaf') {
    return applyLeaf(node, chatSeed);
  }
  return {
    ...node,
    children: node.children.map((child) => applyNode(child, chatSeed)),
  };
}

export function retargetTemplateForWorktree(
  template: SerializablePanelLayoutFile,
  chatSeed: ChatTabPanelSeed | null,
): SerializablePanelLayoutFile | null {
  const leaves: ISerializedPanelLeafNode[] = [];
  collectLeaves(template.grid.root, leaves);
  const hasChatHost = leaves.some(
    (leaf) => leaf.groupId === DEFAULT_CHAT_GROUP_ID,
  );
  if (!hasChatHost) {
    return null;
  }
  return {
    version: PANEL_LAYOUT_FILE_VERSION,
    grid: {
      ...template.grid,
      root: applyNode(template.grid.root, chatSeed),
    },
    activeGroupId: template.activeGroupId,
    mostRecentActiveGroupIds: template.mostRecentActiveGroupIds,
  };
}
