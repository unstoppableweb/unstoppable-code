import type { PanelKind } from '@canopy/protocol/panels';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { BOT_WORK_PANEL_TITLE } from './bot-work-panel';
import {
  DEFAULT_BOT_WORK_PANEL_ID,
  DEFAULT_CHAT_GROUP_ID,
  DEFAULT_EXTRAS_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
} from './panel-group-ids';

const SIDE_PANEL_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>([
  'file-explorer',
  'file-diff',
  'bot-work',
]);

const SIDE_PANEL_SHARE = 0.37;

export interface WorkspacePanelGroups {
  readonly root: string | undefined;
  readonly anchor: string;
  readonly terminalId: string;
  readonly sideId: string;
}

export function workspacePanelGroups(
  layout:
    | Pick<WorktreePanelLayout, 'groups' | 'maximizedGroupId' | 'activeGroupId'>
    | undefined,
  hostGroupId: string | undefined,
): WorkspacePanelGroups {
  const groups = layout?.groups ?? {};
  const root =
    groups[DEFAULT_CHAT_GROUP_ID] && !groups[DEFAULT_CHAT_GROUP_ID].collapsed
      ? DEFAULT_CHAT_GROUP_ID
      : Object.keys(groups).find(
          (id) =>
            !groups[id]?.collapsed &&
            groups[id]?.tabs.some((tab) => tab.kind === 'chat'),
        );
  const anchor =
    layout?.maximizedGroupId ??
    hostGroupId ??
    root ??
    layout?.activeGroupId ??
    DEFAULT_CHAT_GROUP_ID;
  const terminalId =
    Object.keys(groups).find(
      (id) =>
        id !== anchor &&
        groups[id]?.tabs.some((tab) => tab.kind === 'terminal'),
    ) ?? DEFAULT_TERMINAL_GROUP_ID;
  const sideId = groups[DEFAULT_EXTRAS_GROUP_ID]
    ? DEFAULT_EXTRAS_GROUP_ID
    : (Object.keys(groups).find(
        (id) =>
          id !== anchor &&
          id !== terminalId &&
          groups[id]?.tabs.some((tab) => SIDE_PANEL_KINDS.has(tab.kind)),
      ) ?? DEFAULT_EXTRAS_GROUP_ID);
  return { root, anchor, terminalId, sideId };
}

export function openSideGroupId(layout: WorktreePanelLayout): string | null {
  const { root, sideId } = workspacePanelGroups(
    { ...layout, maximizedGroupId: null },
    undefined,
  );
  return layout.groups[sideId] !== undefined && sideId !== root ? sideId : null;
}

export function createWorkspaceSideGroup(
  worktreeKey: string,
  sourceGroupId: string,
  forBotWork = false,
): string | null {
  const filesOpen =
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'file-explorer', instance: undefined }),
    ) !== null;
  const { layouts } = usePanelLayoutStore.getState();
  const taken =
    layouts[worktreeKey]?.groups[DEFAULT_EXTRAS_GROUP_ID] !== undefined;
  const created = usePanelLayoutStore
    .getState()
    .splitGroup(worktreeKey, sourceGroupId, 'right', {
      ...(forBotWork && filesOpen
        ? {
            kind: 'bot-work',
            panelId: DEFAULT_BOT_WORK_PANEL_ID,
            title: BOT_WORK_PANEL_TITLE,
          }
        : { kind: 'file-explorer' }),
      ...(taken ? {} : { groupId: DEFAULT_EXTRAS_GROUP_ID }),
    });
  if (created === null) return null;
  const store = usePanelLayoutStore.getState();
  const current = store.layouts[worktreeKey];
  const view = current?.leafViews.get(created);
  if (current && view) {
    const { height } = current.grid.getViewSize(view);
    store.resizeGroup(worktreeKey, created, {
      width: Math.round(current.grid.width * SIDE_PANEL_SHARE),
      height,
    });
  }
  return created;
}
