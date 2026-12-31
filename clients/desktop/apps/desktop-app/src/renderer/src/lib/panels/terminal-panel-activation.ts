import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type PanelTabDescriptor,
} from '@/stores/panelLayoutStore';
import { requestTerminalFocus } from '@/lib/terminal-focus-intent';
import { requestTerminalSpawn } from '@/lib/terminalSpawnRequests';
import { DEFAULT_CHAT_GROUP_ID } from './panel-group-ids';
import { terminalPanelIdFor } from './terminal-panel-identity';
import { revealPanel } from './panel-reveal';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import {
  ensureMinimalDestination,
  removeMinimalDestinationProbe,
} from './minimal-layout';

export interface TerminalPanelActivationSource {
  readonly layoutKey: string;
  readonly groupId: string;
}

export interface TerminalPanelActivationOptions {
  readonly terminalId?: string;
  readonly title?: string;
  readonly focus?: boolean;
  readonly focusOwnerDocument?: Document;
}

function isFamilyLayout(ownerKey: string, layoutKey: string): boolean {
  return (
    layoutKey === ownerKey || getAuxPanelLayoutOwnerKey(layoutKey) === ownerKey
  );
}

function findAnyTerminalPanel(
  worktreeKey: string,
  targetLayoutKey?: string,
): PanelInstanceLocation | null {
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    if (!isFamilyLayout(worktreeKey, layoutKey)) continue;
    if (targetLayoutKey !== undefined && layoutKey !== targetLayoutKey) {
      continue;
    }
    const groups = Object.entries(layout.groups);
    const activeGroup = groups.find(
      ([groupId]) => groupId === layout.activeGroupId,
    );
    const orderedGroups = activeGroup
      ? [
          activeGroup,
          ...groups.filter(([groupId]) => groupId !== layout.activeGroupId),
        ]
      : groups;
    for (const [groupId, group] of orderedGroups) {
      const activeTab = group.tabs?.find(
        (candidate) =>
          candidate.panelId === group.activePanelId &&
          candidate.kind === 'terminal',
      );
      const tab =
        activeTab ??
        group.tabs?.find((candidate) => candidate.kind === 'terminal');
      if (tab) return { layoutKey, groupId, panelId: tab.panelId };
    }
  }
  return null;
}

function findTerminalPanelInGroup(
  layoutKey: string,
  groupId: string,
): PanelInstanceLocation | null {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId];
  if (!group) return null;
  const panel =
    group.tabs?.find(
      (candidate) =>
        candidate.panelId === group.activePanelId &&
        candidate.kind === 'terminal',
    ) ?? group.tabs?.find((candidate) => candidate.kind === 'terminal');
  return panel ? { layoutKey, groupId, panelId: panel.panelId } : null;
}

export function findTerminalPanelSource(
  worktreeKey: string,
  panelId: string,
): TerminalPanelActivationSource | null {
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    if (!isFamilyLayout(worktreeKey, layoutKey)) continue;
    for (const [groupId, group] of Object.entries(layout.groups)) {
      if (group.tabs?.some((tab) => tab.panelId === panelId)) {
        return { layoutKey, groupId };
      }
    }
  }
  return null;
}

function findGroupTab(
  layoutKey: string,
  groupId: string,
  panelId?: string,
): PanelTabDescriptor | undefined {
  const group =
    usePanelLayoutStore.getState().layouts[layoutKey]?.groups[groupId];
  if (!group) return undefined;
  const targetPanelId = panelId ?? group.activePanelId;
  if (!targetPanelId) return undefined;
  return group.tabs?.find((candidate) => candidate.panelId === targetPanelId);
}

function terminalBindingOf(
  tab: PanelTabDescriptor | undefined,
): string | undefined {
  return tab?.kind === 'terminal' ? tab.instance?.terminalId : undefined;
}

export function getTerminalPanelBindings(worktreeKey: string): string[] {
  const bound: string[] = [];
  const layouts = usePanelLayoutStore.getState().layouts;
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    if (!isFamilyLayout(worktreeKey, layoutKey)) continue;
    for (const group of Object.values(layout.groups))
      for (const tab of group.tabs ?? []) {
        const terminalId = terminalBindingOf(tab);
        if (terminalId !== undefined && !bound.includes(terminalId))
          bound.push(terminalId);
      }
  }
  return bound;
}

export function requestSelectedTerminalPanelFocus(
  layoutKey: string,
  groupId: string,
  panelId: string,
  ownerDocument: Document,
): void {
  const terminalId = terminalBindingOf(
    findGroupTab(layoutKey, groupId, panelId),
  );
  if (terminalId) requestTerminalFocus(terminalId, ownerDocument);
}

export function getTerminalPanelBinding(
  worktreeKey: string,
  panelId: string,
): string | undefined {
  const source = findTerminalPanelSource(worktreeKey, panelId);
  if (!source) return undefined;
  return terminalBindingOf(
    findGroupTab(source.layoutKey, source.groupId, panelId),
  );
}

export function requestRevealedTerminalPanelSpawn(
  projectId: string,
  worktreeId: string,
  layoutKey: string,
  groupId: string,
  panelId?: string,
): void {
  const tab = findGroupTab(layoutKey, groupId, panelId);
  if (!tab || tab.kind !== 'terminal') return;
  if (tab.instance?.terminalId) return;
  requestTerminalSpawn({
    projectId,
    worktreeId,
    layoutKey,
    panelId: tab.panelId,
    mode: 'ensure',
    requestedAt: Date.now(),
  });
}

function validSourceLayoutKey(
  worktreeKey: string,
  source: TerminalPanelActivationSource | null | undefined,
): string | null {
  if (!source) return null;
  return isFamilyLayout(worktreeKey, source.layoutKey)
    ? source.layoutKey
    : null;
}

export function ensureTerminalPanelVisible(
  worktreeKey: string,
  source?: TerminalPanelActivationSource | null,
  options: TerminalPanelActivationOptions = {},
): PanelInstanceLocation | null {
  const store = usePanelLayoutStore.getState();
  const focus = options.focus !== false;
  const terminalId = options.terminalId?.trim();
  const finalizeLocation = (
    location: PanelInstanceLocation,
  ): PanelInstanceLocation => {
    if (focus && terminalId && options.focusOwnerDocument) {
      requestTerminalFocus(terminalId, options.focusOwnerDocument);
    }
    return location;
  };
  const sourceLayoutKey = validSourceLayoutKey(worktreeKey, source);
  const sourceLayout = sourceLayoutKey
    ? store.layouts[sourceLayoutKey]
    : undefined;
  const sourceGroupId =
    sourceLayoutKey !== null && source && sourceLayout?.groups[source.groupId]
      ? source.groupId
      : null;
  const minimal = getWorkspaceLayoutMode(worktreeKey) === 'minimal';
  let minimalTargetGroupId: string | null = null;

  if (minimal && !terminalId) {
    minimalTargetGroupId = ensureMinimalDestination(worktreeKey, 'terminal');
  }
  if (terminalId) {
    const existing = findPanelByInstanceKey(
      worktreeKey,
      `terminal:${terminalId}`,
    );
    if (existing) {
      revealPanel(existing, { focus });
      return finalizeLocation(existing);
    }

    const placeholder = findPanelByInstanceKey(worktreeKey, 'terminal:');
    if (placeholder) {
      const replaced = store.replaceTab(
        placeholder.layoutKey,
        placeholder.groupId,
        placeholder.panelId,
        {
          panelId: placeholder.panelId,
          kind: 'terminal',
          ...(options.title ? { title: options.title } : {}),
          instance: { terminalId },
        },
      );
      if (replaced) {
        revealPanel(placeholder, { focus });
        return finalizeLocation(placeholder);
      }
    }
  } else {
    const existing = minimal
      ? minimalTargetGroupId === null
        ? null
        : findTerminalPanelInGroup(worktreeKey, minimalTargetGroupId)
      : ((sourceLayoutKey
          ? findAnyTerminalPanel(worktreeKey, sourceLayoutKey)
          : findPanelByInstanceKey(worktreeKey, 'terminal:')) ??
        (sourceLayoutKey ? null : findAnyTerminalPanel(worktreeKey)));
    if (existing) {
      revealPanel(existing, { focus });
      return existing;
    }
  }

  const existingTerminal = sourceLayoutKey
    ? findAnyTerminalPanel(worktreeKey, sourceLayoutKey)
    : findAnyTerminalPanel(worktreeKey);
  const layoutKey =
    existingTerminal?.layoutKey ?? sourceLayoutKey ?? worktreeKey;
  const layout = store.layouts[layoutKey];
  if (!layout) return null;

  if (minimal && minimalTargetGroupId === null) {
    minimalTargetGroupId = ensureMinimalDestination(worktreeKey, 'terminal');
  }

  if (minimalTargetGroupId !== null) {
    const placeholder = findPanelByInstanceKey(worktreeKey, 'terminal:');
    if (placeholder) {
      if (!terminalId) {
        revealPanel(placeholder, { focus });
        return placeholder;
      }
      const replaced = store.replaceTab(
        placeholder.layoutKey,
        placeholder.groupId,
        placeholder.panelId,
        {
          panelId: placeholder.panelId,
          kind: 'terminal',
          ...(options.title ? { title: options.title } : {}),
          instance: { terminalId },
        },
      );
      if (replaced) {
        revealPanel(placeholder, { focus });
        return finalizeLocation(placeholder);
      }
    }
  }

  const targetGroupId =
    (minimal ? minimalTargetGroupId : existingTerminal?.groupId) ??
    (sourceLayoutKey === layoutKey ? sourceGroupId : null) ??
    (layout.groups[DEFAULT_CHAT_GROUP_ID]
      ? DEFAULT_CHAT_GROUP_ID
      : layout.activeGroupId);
  if (targetGroupId === null) return null;

  const instance = terminalId ? { terminalId } : undefined;
  const panelId = terminalId ? terminalPanelIdFor(terminalId) : undefined;
  if (!minimal && focus && existingTerminal === null) {
    const newGroupId = store.splitGroup(layoutKey, targetGroupId, 'down', {
      kind: 'terminal',
      ...(panelId ? { panelId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(instance ? { instance } : {}),
    });
    if (!newGroupId) return null;
    const createdPanelId =
      panelId ??
      usePanelLayoutStore.getState().layouts[layoutKey]?.groups[newGroupId]
        ?.activePanelId;
    return createdPanelId
      ? finalizeLocation({
          layoutKey,
          groupId: newGroupId,
          panelId: createdPanelId,
        })
      : null;
  }
  const added = store.addTab(layoutKey, targetGroupId, 'terminal', {
    ...(panelId ? { panelId } : {}),
    ...(options.title ? { title: options.title } : {}),
    ...(instance ? { instance } : {}),
    activate: focus,
  });
  if (!added) return null;
  const location = { layoutKey, groupId: targetGroupId, panelId: added };
  if (minimal) {
    removeMinimalDestinationProbe(worktreeKey, 'bottom');
    revealPanel(location, { focus });
  }
  return finalizeLocation(location);
}
