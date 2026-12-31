import type { PanelLayoutViewModel } from '@canopy/ui-shared/panels';
import {
  isMacPlatform,
  isShortcutEvent,
  type ShortcutEventLike,
} from '../../find/shortcut-target';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
  type PanelLayoutState,
} from './panel-layout-store';
import { getPanelTabSelectionHandler } from './panel-tab-selection';
import { shownPanelLayout, type IsPanelTabHidden } from './shown-panel-layout';

export type PanelCommandId =
  | 'panel-split-right'
  | 'panel-split-down'
  | 'panel-focus-next-group'
  | 'panel-focus-previous-group'
  | 'panel-focus-group-left'
  | 'panel-focus-group-right'
  | 'panel-focus-group-up'
  | 'panel-focus-group-down'
  | 'panel-move-to-next-group'
  | 'panel-toggle-maximize'
  | 'panel-close-group'
  | 'panel-even-sizes'
  | 'panel-select-next-tab'
  | 'panel-select-previous-tab';

export interface PanelCommand {
  readonly id: PanelCommandId;
  isAvailable(viewModel: PanelLayoutViewModel, worktreeKey: string): boolean;
  run(
    worktreeKey: string,
    viewModel: PanelLayoutViewModel,
    activeGroupId: string,
  ): void;
}

export interface PanelShortcutBinding {
  readonly id: PanelCommandId;
  readonly key: string;
  readonly code?: string;
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly platform?: 'mac' | 'other';
  readonly editableSafe?: boolean;
}

export interface PanelTabLocation {
  readonly groupId: string;
  readonly panelId: string;
}

function store(): PanelLayoutState {
  return usePanelLayoutStore.getState();
}

function hasActiveGroup(viewModel: PanelLayoutViewModel): boolean {
  return viewModel.activeGroupId !== null && viewModel.groups.length > 0;
}

function hasMultipleGroups(viewModel: PanelLayoutViewModel): boolean {
  return hasActiveGroup(viewModel) && viewModel.groups.length > 1;
}

function cycleGroupId(
  viewModel: PanelLayoutViewModel,
  offset: 1 | -1,
): string | null {
  const ids = viewModel.groups.map((group) => group.groupId);
  if (ids.length < 2 || viewModel.activeGroupId === null) {
    return null;
  }
  const index = ids.indexOf(viewModel.activeGroupId);
  if (index === -1) {
    return null;
  }
  return ids[(index + offset + ids.length) % ids.length];
}

function cycleTabTarget(
  viewModel: PanelLayoutViewModel,
  offset: 1 | -1,
): PanelTabLocation | null {
  const activeGroup = viewModel.groups.find(
    (group) => group.groupId === viewModel.activeGroupId,
  );
  if (!activeGroup) {
    return null;
  }
  return cycleTabInGroup(activeGroup, activeGroup.activePanelId, offset);
}

function cycleTabInGroup(
  group: PanelLayoutViewModel['groups'][number],
  fromPanelId: string | null,
  offset: 1 | -1,
): PanelTabLocation | null {
  if (group.tabs.length < 2) {
    return null;
  }
  const ids = group.tabs.map((tab) => tab.panelId);
  const index = fromPanelId === null ? -1 : ids.indexOf(fromPanelId);
  const targetIndex =
    index === -1
      ? offset === 1
        ? 0
        : ids.length - 1
      : (index + offset + ids.length) % ids.length;
  return { groupId: group.groupId, panelId: ids[targetIndex] };
}

function hasCyclableTabs(viewModel: PanelLayoutViewModel): boolean {
  return cycleTabTarget(viewModel, 1) !== null;
}

function selectCycledTab(
  worktreeKey: string,
  viewModel: PanelLayoutViewModel,
  offset: 1 | -1,
): void {
  const target = cycleTabTarget(viewModel, offset);
  if (target !== null) {
    selectTabLikeClick(worktreeKey, target);
  }
}

function selectTabLikeClick(
  worktreeKey: string,
  target: PanelTabLocation,
): void {
  const select = getPanelTabSelectionHandler(worktreeKey);
  if (select) {
    select(target.groupId, target.panelId);
  } else {
    store().selectTab(worktreeKey, target.groupId, target.panelId);
  }
}

function activePanelIdOfActiveGroup(
  viewModel: PanelLayoutViewModel,
): string | null {
  const activeGroup = viewModel.groups.find(
    (group) => group.groupId === viewModel.activeGroupId,
  );
  return activeGroup?.activePanelId ?? null;
}

export const PANEL_COMMANDS: readonly PanelCommand[] = [
  {
    id: 'panel-split-right',
    isAvailable: hasActiveGroup,
    run: (
      worktreeKey: string,
      _viewModel: PanelLayoutViewModel,
      activeGroupId: string,
    ): void => {
      store().splitGroup(worktreeKey, activeGroupId, 'right');
    },
  },
  {
    id: 'panel-split-down',
    isAvailable: hasActiveGroup,
    run: (
      worktreeKey: string,
      _viewModel: PanelLayoutViewModel,
      activeGroupId: string,
    ): void => {
      store().splitGroup(worktreeKey, activeGroupId, 'down');
    },
  },
  {
    id: 'panel-focus-next-group',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string, viewModel: PanelLayoutViewModel): void => {
      const target = cycleGroupId(viewModel, 1);
      if (target !== null) {
        store().focusGroup(worktreeKey, target);
      }
    },
  },
  {
    id: 'panel-focus-previous-group',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string, viewModel: PanelLayoutViewModel): void => {
      const target = cycleGroupId(viewModel, -1);
      if (target !== null) {
        store().focusGroup(worktreeKey, target);
      }
    },
  },
  {
    id: 'panel-focus-group-left',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string): void => {
      store().focusGroupInDirection(worktreeKey, 'left');
    },
  },
  {
    id: 'panel-focus-group-right',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string): void => {
      store().focusGroupInDirection(worktreeKey, 'right');
    },
  },
  {
    id: 'panel-focus-group-up',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string): void => {
      store().focusGroupInDirection(worktreeKey, 'up');
    },
  },
  {
    id: 'panel-focus-group-down',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string): void => {
      store().focusGroupInDirection(worktreeKey, 'down');
    },
  },
  {
    id: 'panel-move-to-next-group',
    isAvailable: (
      viewModel: PanelLayoutViewModel,
      worktreeKey: string,
    ): boolean => {
      const panelId = activePanelIdOfActiveGroup(viewModel);
      const target = cycleGroupId(viewModel, 1);
      return (
        hasMultipleGroups(viewModel) &&
        panelId !== null &&
        target !== null &&
        store().canMovePanel(worktreeKey, panelId, target, 'center')
      );
    },
    run: (worktreeKey: string, viewModel: PanelLayoutViewModel): void => {
      const panelId = activePanelIdOfActiveGroup(viewModel);
      const target = cycleGroupId(viewModel, 1);
      if (panelId !== null && target !== null) {
        store().movePanel(worktreeKey, panelId, target, 'center');
      }
    },
  },
  {
    id: 'panel-toggle-maximize',
    isAvailable: hasMultipleGroups,
    run: (
      worktreeKey: string,
      viewModel: PanelLayoutViewModel,
      activeGroupId: string,
    ): void => {
      store().maximizeGroup(
        worktreeKey,
        activeGroupId,
        viewModel.maximizedGroupId !== activeGroupId,
      );
    },
  },
  {
    id: 'panel-close-group',
    isAvailable: hasMultipleGroups,
    run: (
      worktreeKey: string,
      _viewModel: PanelLayoutViewModel,
      activeGroupId: string,
    ): void => {
      store().closeGroup(worktreeKey, activeGroupId);
    },
  },
  {
    id: 'panel-even-sizes',
    isAvailable: hasMultipleGroups,
    run: (worktreeKey: string): void => {
      store().arrangeGroups(worktreeKey, 'even');
    },
  },
  {
    id: 'panel-select-next-tab',
    isAvailable: hasCyclableTabs,
    run: (worktreeKey: string, viewModel: PanelLayoutViewModel): void => {
      selectCycledTab(worktreeKey, viewModel, 1);
    },
  },
  {
    id: 'panel-select-previous-tab',
    isAvailable: hasCyclableTabs,
    run: (worktreeKey: string, viewModel: PanelLayoutViewModel): void => {
      selectCycledTab(worktreeKey, viewModel, -1);
    },
  },
];

export const PANEL_SHORTCUT_BINDINGS: readonly PanelShortcutBinding[] = [
  { id: 'panel-split-right', key: '\\' },
  { id: 'panel-split-down', key: 'd', shift: true },
  { id: 'panel-focus-next-group', key: ']' },
  { id: 'panel-focus-previous-group', key: '[' },
  { id: 'panel-focus-group-left', key: 'ArrowLeft', alt: true },
  { id: 'panel-focus-group-right', key: 'ArrowRight', alt: true },
  { id: 'panel-focus-group-up', key: 'ArrowUp', alt: true },
  { id: 'panel-focus-group-down', key: 'ArrowDown', alt: true },
  { id: 'panel-move-to-next-group', key: 'm', shift: true },
  { id: 'panel-toggle-maximize', key: 'f', shift: true },
  { id: 'panel-close-group', key: 'w', shift: true },
  { id: 'panel-even-sizes', key: 'e', shift: true },
  {
    id: 'panel-select-next-tab',
    key: ']',
    code: 'BracketRight',
    shift: true,
    platform: 'mac',
    editableSafe: true,
  },
  {
    id: 'panel-select-previous-tab',
    key: '[',
    code: 'BracketLeft',
    shift: true,
    platform: 'mac',
    editableSafe: true,
  },
  {
    id: 'panel-select-next-tab',
    key: 'Tab',
    platform: 'other',
    editableSafe: true,
  },
  {
    id: 'panel-select-previous-tab',
    key: 'Tab',
    shift: true,
    platform: 'other',
    editableSafe: true,
  },
  {
    id: 'panel-select-next-tab',
    key: 'PageDown',
    platform: 'other',
    editableSafe: true,
  },
  {
    id: 'panel-select-previous-tab',
    key: 'PageUp',
    platform: 'other',
    editableSafe: true,
  },
];

export function matchesPanelShortcutBinding(
  event: ShortcutEventLike,
  binding: PanelShortcutBinding,
): boolean {
  if (event.isComposing) {
    return false;
  }
  const isMac = isMacPlatform();
  if (
    binding.platform !== undefined &&
    binding.platform !== (isMac ? 'mac' : 'other')
  ) {
    return false;
  }
  if (binding.code === undefined) {
    return isShortcutEvent(event, binding.key, {
      shift: binding.shift,
      alt: binding.alt,
    });
  }
  return (
    event.code === binding.code &&
    event.altKey === (binding.alt === true) &&
    event.shiftKey === (binding.shift === true) &&
    (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}

export function findEditableSafePanelShortcut(
  event: ShortcutEventLike,
): PanelShortcutBinding | undefined {
  return PANEL_SHORTCUT_BINDINGS.find(
    (binding) =>
      binding.editableSafe === true &&
      matchesPanelShortcutBinding(event, binding),
  );
}

export function selectAdjacentPanelTab(
  worktreeKey: string,
  from: PanelTabLocation,
  direction: 'next' | 'previous',
  isTabHidden?: IsPanelTabHidden,
): boolean {
  const viewModel = getPanelLayoutViewModel(worktreeKey);
  if (viewModel === null) return false;
  const group = shownPanelLayout(viewModel, isTabHidden).groups.find(
    (candidate) => candidate.groupId === from.groupId,
  );
  if (
    group === undefined ||
    !group.tabs.some((tab) => tab.panelId === from.panelId)
  ) {
    return false;
  }
  const target = cycleTabInGroup(
    group,
    from.panelId,
    direction === 'next' ? 1 : -1,
  );
  if (target === null) {
    return false;
  }
  selectTabLikeClick(worktreeKey, target);
  return true;
}

export function getPanelCommand(id: PanelCommandId): PanelCommand | undefined {
  return PANEL_COMMANDS.find((command) => command.id === id);
}

export function isPanelCommandAvailable(
  id: PanelCommandId,
  worktreeKey: string | null,
): boolean {
  if (worktreeKey === null) {
    return false;
  }
  const command = getPanelCommand(id);
  const viewModel = getPanelLayoutViewModel(worktreeKey);
  return (
    command !== undefined &&
    viewModel !== null &&
    command.isAvailable(viewModel, worktreeKey)
  );
}

export function runPanelCommand(
  id: PanelCommandId,
  worktreeKey: string,
): boolean {
  const command = getPanelCommand(id);
  const viewModel = getPanelLayoutViewModel(worktreeKey);
  if (!command || viewModel === null) {
    return false;
  }
  const activeGroupId = viewModel.activeGroupId;
  if (activeGroupId === null || !command.isAvailable(viewModel, worktreeKey)) {
    return false;
  }
  command.run(worktreeKey, viewModel, activeGroupId);
  return true;
}
