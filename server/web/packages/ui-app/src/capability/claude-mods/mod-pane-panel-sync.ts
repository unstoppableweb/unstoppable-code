import type { CanopyClient } from '@canopy/app-core';
import {
  clampPanelTitle,
  isModPanePanelInstance,
  type PanelKind,
} from '@canopy/protocol';
import {
  findExtensionUiDismiss,
  type ClaudeModPane,
  type ClaudeModPaneRoster,
  type ClaudeModSurfaceCommand,
} from '@canopy/protocol/extension-ui';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
  type WorktreePanelLayout,
} from '../../code/panels/panel-layout-store';
import {
  focusClaudeModPane,
  readClaudeModSurface,
  watchClaudeModPaneRosters,
  type ClaudeModSurfaceChat,
} from './ClaudeModSurface';

export const MOD_PANE_PANEL_NAME = 'Mod pane';

const KIND = 'mod-pane' satisfies PanelKind;

export interface ClaudeModPanePanelSeed {
  readonly kind: 'mod-pane';
  readonly panelId: string;
  readonly title: string;
  readonly instance: { readonly chatId: string; readonly paneId: string };
}

export type ClaudeModPanePanelOpenResult =
  | {
      readonly status: 'revealed' | 'placed';
      readonly location: PanelInstanceLocation;
    }
  | { readonly status: 'unavailable' | 'failed' };

export interface ClaudeModPanePanelHost {
  readonly client: CanopyClient;
  readonly layoutKeyFor: (chat: ClaudeModSurfaceChat) => string;
  readonly chatFor: (
    ownerKey: string,
    chatId: string,
  ) => ClaudeModSurfaceChat | null;
  readonly openPanel: (
    chat: ClaudeModSurfaceChat,
    seed: ClaudeModPanePanelSeed,
  ) => Promise<ClaudeModPanePanelOpenResult>;
  readonly composerIsIdle: (chat: ClaudeModSurfaceChat) => boolean;
  readonly whenTurnEnds?: (
    chat: ClaudeModSurfaceChat,
    onEnd: () => void,
  ) => () => void;
  readonly settlesFocusRequests: boolean;
  readonly reportError: (error: unknown) => void;
}

function paneTitle(pane: Pick<ClaudeModPane, 'title'>): string {
  const title = pane.title.trim();
  return clampPanelTitle(title.length > 0 ? title : MOD_PANE_PANEL_NAME);
}

export function modPanePanelInstanceKey(
  chatId: string,
  paneId: string,
): string {
  return getPanelInstanceKey({ kind: KIND, instance: { chatId, paneId } });
}

export function modPanePanelSeed(
  chat: ClaudeModSurfaceChat,
  pane: Pick<ClaudeModPane, 'id' | 'title'>,
): ClaudeModPanePanelSeed | null {
  const instance = { chatId: chat.chatId, paneId: pane.id };
  if (!isModPanePanelInstance(instance)) return null;
  return {
    kind: KIND,
    panelId: `panel-mod-pane-${chat.chatId.replace(/[^A-Za-z0-9_-]/g, '_')}-${pane.id}`,
    title: paneTitle(pane),
    instance,
  };
}

interface ModPaneBinding {
  readonly layoutKey: string;
  readonly chat: ClaudeModSurfaceChat;
  readonly paneId: string;
}

function collectBindings(
  host: ClaudeModPanePanelHost,
  layouts: Readonly<Record<string, WorktreePanelLayout>>,
): Map<string, ModPaneBinding> {
  const bindings = new Map<string, ModPaneBinding>();
  for (const [layoutKey, layout] of Object.entries(layouts)) {
    const ownerKey = getAuxPanelLayoutOwnerKey(layoutKey) ?? layoutKey;
    for (const group of Object.values(layout.groups)) {
      for (const tab of group.tabs) {
        if (tab.kind !== KIND || !isModPanePanelInstance(tab.instance)) {
          continue;
        }
        const chat = host.chatFor(ownerKey, tab.instance.chatId);
        if (chat === null) continue;
        bindings.set(getPanelInstanceKey(tab), {
          layoutKey,
          chat,
          paneId: tab.instance.paneId,
        });
      }
    }
  }
  return bindings;
}

export function installClaudeModPanePanelSync(
  host: ClaudeModPanePanelHost,
): () => void {
  const { client } = host;
  let stopped = false;
  let bindings = collectBindings(host, usePanelLayoutStore.getState().layouts);
  const closedByMod = new Set<string>();
  const droppedByMod = new Set<string>();
  const unplaced = new Map<
    string,
    { readonly chat: ClaudeModSurfaceChat; readonly paneId: string }
  >();
  let pendingSweep = false;

  const send = (
    chat: ClaudeModSurfaceChat,
    command: ClaudeModSurfaceCommand,
  ): void => {
    client
      .command('claudeMods.surfaceCommand', { ...chat, command })
      .catch(host.reportError);
  };

  const openModPanePanel = (
    chat: ClaudeModSurfaceChat,
    pane: ClaudeModPane,
  ): Promise<ClaudeModPanePanelOpenResult> => {
    const seed = modPanePanelSeed(chat, pane);
    return seed === null
      ? Promise.resolve({ status: 'failed' })
      : host.openPanel(chat, seed);
  };

  const closePane = (binding: ModPaneBinding): void => {
    const tree = readClaudeModSurface(client, binding.chat).panes[
      binding.paneId
    ];
    send(
      binding.chat,
      findExtensionUiDismiss(tree ?? null) ?? {
        kind: 'pane-close',
        paneId: binding.paneId,
      },
    );
  };

  const sweepLayouts = (): void => {
    const { layouts } = usePanelLayoutStore.getState();
    const next = collectBindings(host, layouts);
    for (const [key, binding] of bindings) {
      if (next.has(key) || closedByMod.has(key)) continue;
      if (layouts[binding.layoutKey] !== undefined) closePane(binding);
    }
    bindings = next;
    closedByMod.clear();
    for (const [key, { chat, paneId }] of unplaced) {
      unplaced.delete(key);
      const pane = readClaudeModSurface(client, chat).roster.panes.find(
        (open) => open.id === paneId,
      );
      if (pane !== undefined) openFromRoster(chat, pane);
    }
  };

  const scheduleSweep = (): void => {
    if (pendingSweep) return;
    pendingSweep = true;
    queueMicrotask((): void => {
      if (!pendingSweep || stopped) return;
      pendingSweep = false;
      sweepLayouts();
    });
  };

  const openFromRoster = (
    chat: ClaudeModSurfaceChat,
    pane: ClaudeModPane,
  ): void => {
    const instanceKey = modPanePanelInstanceKey(chat.chatId, pane.id);
    droppedByMod.delete(instanceKey);
    void openModPanePanel(chat, pane).then((opened): void => {
      if (stopped) return;
      if (opened.status !== 'placed' && opened.status !== 'revealed') {
        if (!droppedByMod.delete(instanceKey)) {
          unplaced.set(instanceKey, { chat, paneId: pane.id });
        }
        return;
      }
      if (!droppedByMod.delete(instanceKey)) return;
      closedByMod.add(instanceKey);
      const { location } = opened;
      usePanelLayoutStore
        .getState()
        .closeTab(location.layoutKey, location.groupId, location.panelId);
    });
  };

  const refuseFocusRequest = (chat: ClaudeModSurfaceChat): void => {
    if (!host.settlesFocusRequests) return;
    const { roster } = readClaudeModSurface(client, chat);
    send(chat, { kind: 'pane-focus', paneId: roster.focusedId });
  };

  const turnWaits = new Map<string, () => void>();
  const chatWaitKey = (chat: ClaudeModSurfaceChat): string =>
    [chat.projectId, chat.worktreeId, chat.chatId].join('\u0000');
  const cancelTurnWait = (chat: ClaudeModSurfaceChat): void => {
    const key = chatWaitKey(chat);
    turnWaits.get(key)?.();
    turnWaits.delete(key);
  };

  const answerFocusRequest = (
    chat: ClaudeModSurfaceChat,
    pane: ClaudeModPane,
    afterTurn = false,
  ): void => {
    cancelTurnWait(chat);
    if (!host.composerIsIdle(chat)) {
      if (!afterTurn && host.whenTurnEnds) {
        const key = chatWaitKey(chat);
        let settled = false;
        const cancel = host.whenTurnEnds(chat, (): void => {
          settled = true;
          turnWaits.delete(key);
          if (stopped) return;
          const { roster } = readClaudeModSurface(client, chat);
          if (roster.focusRequestedId === pane.id) {
            answerFocusRequest(chat, pane, true);
          }
        });
        if (!settled) turnWaits.set(key, cancel);
        return;
      }
      refuseFocusRequest(chat);
      return;
    }
    void openModPanePanel(chat, pane).then((opened): void => {
      if (stopped) return;
      const { roster } = readClaudeModSurface(client, chat);
      if (roster.focusRequestedId !== pane.id) return;
      if (
        (opened.status !== 'placed' && opened.status !== 'revealed') ||
        !host.composerIsIdle(chat)
      ) {
        refuseFocusRequest(chat);
        return;
      }
      focusClaudeModPane(client, chat, pane.id);
    });
  };

  const onRoster = (
    chat: ClaudeModSurfaceChat,
    roster: ClaudeModPaneRoster,
    previous: ClaudeModPaneRoster,
    reset: boolean,
  ): void => {
    const asked = roster.panes.find(
      (pane) => pane.id === roster.focusRequestedId,
    );
    if (
      asked !== undefined &&
      roster.focusRequestedId !== previous.focusRequestedId
    ) {
      answerFocusRequest(chat, asked);
    } else if (asked === undefined) {
      cancelTurnWait(chat);
    }
    const worktreeKey = host.layoutKeyFor(chat);
    const before = new Map(previous.panes.map((pane) => [pane.id, pane]));
    const now = new Set(roster.panes.map((pane) => pane.id));
    for (const pane of roster.panes) {
      const listed = before.get(pane.id);
      if (listed === undefined) {
        openFromRoster(chat, pane);
        continue;
      }
      if (listed.title === pane.title) continue;
      const location = findPanelByInstanceKey(
        worktreeKey,
        modPanePanelInstanceKey(chat.chatId, pane.id),
      );
      if (location === null) continue;
      usePanelLayoutStore
        .getState()
        .updateTabInstanceTitle(worktreeKey, location.panelId, paneTitle(pane));
    }
    if (reset) {
      for (const paneId of before.keys()) {
        if (!now.has(paneId)) {
          unplaced.delete(modPanePanelInstanceKey(chat.chatId, paneId));
        }
      }
      return;
    }
    for (const paneId of before.keys()) {
      if (now.has(paneId)) continue;
      const instanceKey = modPanePanelInstanceKey(chat.chatId, paneId);
      if (unplaced.delete(instanceKey)) continue;
      const location = findPanelByInstanceKey(worktreeKey, instanceKey);
      if (location === null) {
        droppedByMod.add(instanceKey);
        continue;
      }
      closedByMod.add(instanceKey);
      usePanelLayoutStore
        .getState()
        .closeTab(location.layoutKey, location.groupId, location.panelId);
    }
  };

  let previousLayouts = usePanelLayoutStore.getState().layouts;
  const unsubscribers = [
    watchClaudeModPaneRosters(client, onRoster),
    usePanelLayoutStore.subscribe((state) => {
      if (state.layouts === previousLayouts) return;
      previousLayouts = state.layouts;
      scheduleSweep();
    }),
  ];
  return (): void => {
    stopped = true;
    pendingSweep = false;
    for (const unsubscribe of unsubscribers) unsubscribe();
    for (const cancel of turnWaits.values()) cancel();
    turnWaits.clear();
  };
}
