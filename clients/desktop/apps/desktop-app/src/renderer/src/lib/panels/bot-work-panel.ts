import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ISerializedPanelNode } from '@canopy/protocol/panels';
import { shownPanelLayout } from '@canopy/ui-app/panel-layout-store';
import type { PanelLayoutViewModel } from '@canopy/ui-shared/panels';
import { splitWorktreeKey } from '@/stores/chat/utils';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  getPanelLayoutViewModel,
  isAuxPanelLayoutKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import {
  desktopBotWorkGate,
  isDesktopBotWorkEnabled,
  whenDesktopBotWorkConfirmed,
} from '@/lib/bots/bot-work-enabled';
import { DEFAULT_BOT_WORK_PANEL_ID } from './panel-group-ids';

export const BOT_WORK_PANEL_TITLE = 'Work';
export const BOT_WORK_PANEL_ADD_LABEL = 'Bot work';

interface OpenedBotSide {
  readonly groupId: string;
  readonly placement: string;
}

const unarrangedBotLayouts = new Map<string, OpenedBotSide | null>();
let awaitingGate = false;

export function hasBotWorkPanel(worktreeKey: string): boolean {
  return (
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'bot-work', instance: undefined }),
    ) !== null
  );
}

export function canAddBotWorkPanel(worktreeKey: string): boolean {
  return (
    isDesktopBotWorkEnabled() &&
    !isAuxPanelLayoutKey(worktreeKey) &&
    isBotProjectId(splitWorktreeKey(worktreeKey).projectId)
  );
}

export function isBotWorkTabHidden(tab: { readonly kind: string }): boolean {
  return tab.kind === 'bot-work' && !isDesktopBotWorkEnabled();
}

export function shownBotPanelLayout(
  layoutKey: string,
): PanelLayoutViewModel | null {
  const saved = getPanelLayoutViewModel(layoutKey);
  return saved === null ? null : shownPanelLayout(saved, isBotWorkTabHidden);
}

export function noteUnarrangedBotLayout(worktreeKey: string): void {
  if (isBotProjectId(splitWorktreeKey(worktreeKey).projectId))
    unarrangedBotLayouts.set(worktreeKey, null);
}

function settleBotWorkDefault(worktreeKey: string): void {
  const opened = unarrangedBotLayouts.get(worktreeKey);
  if (!opened || !gateConfirmed()) return;
  unarrangedBotLayouts.set(worktreeKey, null);
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  const group = layout?.groups[opened.groupId];
  if (group === undefined || group.collapsed !== undefined) return;
  const showsWork =
    opened.placement === panelPlacement(worktreeKey) &&
    takeBotWorkDefault(worktreeKey) === 'now';
  forgetUnarrangedBotLayout(worktreeKey);
  if (!showsWork) return;
  addBotWorkTab(worktreeKey, opened.groupId);
  if (layout?.activeGroupId)
    usePanelLayoutStore
      .getState()
      .focusGroup(worktreeKey, layout.activeGroupId);
}

export function awaitBotWorkDefault(
  worktreeKey: string,
  groupId: string,
): void {
  unarrangedBotLayouts.set(worktreeKey, {
    groupId,
    placement: panelPlacement(worktreeKey),
  });
  if (awaitingGate) return;
  awaitingGate = true;
  whenDesktopBotWorkConfirmed()
    .finally(() => {
      awaitingGate = false;
    })
    .then(() => {
      for (const key of Array.from(unarrangedBotLayouts.keys()))
        settleBotWorkDefault(key);
    })
    .catch(reportClientAppError);
}

function gateConfirmed(): boolean {
  const gate = desktopBotWorkGate();
  return gate === 'on' || gate === 'off';
}

export function noteBotPanelsResized(worktreeKey: string): void {
  if (unarrangedBotLayouts.get(worktreeKey))
    forgetUnarrangedBotLayout(worktreeKey);
}

function nodePlacement(node: ISerializedPanelNode): unknown {
  return node.type === 'leaf'
    ? [node.groupId, node.maximized === true]
    : { children: node.children.map(nodePlacement) };
}

function panelPlacement(worktreeKey: string): string {
  const saved = usePanelLayoutStore.getState().serializeLayout(worktreeKey);
  return JSON.stringify(
    saved === null
      ? null
      : [saved.grid.orientation, nodePlacement(saved.grid.root)],
  );
}

export function leaveHiddenWork(worktreeKey: string): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  if (!layout) return;
  const { maximizedGroupId } = layout;
  const leftGroupId = maximizedGroupId ?? layout.activeGroupId;
  if (leftGroupId === null) return;
  const tabs = layout.groups[leftGroupId]?.tabs ?? [];
  if (tabs.length === 0 || !tabs.every(isBotWorkTabHidden)) return;
  if (maximizedGroupId !== null)
    store.maximizeGroup(worktreeKey, maximizedGroupId, false);
  const shown = shownBotPanelLayout(worktreeKey)?.activeGroupId ?? null;
  if (shown !== null) store.focusGroup(worktreeKey, shown);
}

export function collapseHiddenWorkGroup(
  worktreeKey: string,
  groupId: string,
): void {
  const store = usePanelLayoutStore.getState();
  const layout = store.layouts[worktreeKey];
  const tabs = layout?.groups[groupId]?.tabs ?? [];
  if (tabs.length === 0 || !tabs.every(isBotWorkTabHidden)) return;
  if (layout?.maximizedGroupId === groupId)
    store.maximizeGroup(worktreeKey, groupId, false);
  store.collapseGroup(worktreeKey, groupId);
}

export function forgetUnarrangedBotLayout(worktreeKey: string): void {
  unarrangedBotLayouts.delete(worktreeKey);
}

function panelArrangement(layout: WorktreePanelLayout): string {
  return JSON.stringify(
    Object.entries(layout.groups).map(([groupId, group]) => [
      groupId,
      group.tabs.filter((tab) => tab.kind !== 'chat').map((tab) => tab.panelId),
    ]),
  );
}

export function noteBotPanelsArranged(
  worktreeKey: string,
  before: WorktreePanelLayout,
  after: WorktreePanelLayout,
): void {
  if (
    unarrangedBotLayouts.has(worktreeKey) &&
    panelArrangement(before) !== panelArrangement(after)
  )
    unarrangedBotLayouts.delete(worktreeKey);
}

export function takeBotWorkDefault(
  worktreeKey: string,
): 'now' | 'after-flags' | null {
  if (!unarrangedBotLayouts.has(worktreeKey) || desktopBotWorkGate() === 'off')
    return null;
  if (!gateConfirmed()) return 'after-flags';
  unarrangedBotLayouts.delete(worktreeKey);
  return hasBotWorkPanel(worktreeKey) ? null : 'now';
}

export function addBotWorkTab(
  worktreeKey: string,
  groupId: string,
  activate = true,
): void {
  usePanelLayoutStore.getState().addTab(worktreeKey, groupId, 'bot-work', {
    panelId: DEFAULT_BOT_WORK_PANEL_ID,
    title: BOT_WORK_PANEL_TITLE,
    activate,
  });
}
