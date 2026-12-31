import {
  getPanelCommand,
  PANEL_COMMANDS as SHARED_PANEL_COMMANDS,
  runPanelCommand as runSharedPanelCommand,
  selectAdjacentPanelTab as selectSharedAdjacentPanelTab,
  type PanelCommandId,
  type PanelTabLocation,
} from '@canopy/ui-app/panel-commands';
import type { CommandId } from '@/lib/keyboardShortcuts';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
import { isBotWorkTabHidden } from '@/lib/panels/bot-work-panel';
import { closePanelGroup } from '@/lib/panels/chat-panel-sync';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';

const PANEL_COMMANDS = SHARED_PANEL_COMMANDS satisfies readonly {
  readonly id: CommandId;
}[];

export {
  findEditableSafePanelShortcut,
  getPanelCommand,
  isPanelCommandAvailable,
  matchesPanelShortcutBinding,
  PANEL_SHORTCUT_BINDINGS,
  type PanelCommand,
  type PanelCommandId,
  type PanelShortcutBinding,
} from '@canopy/ui-app/panel-commands';
export { PANEL_COMMANDS };

export function runPanelCommand(
  id: PanelCommandId,
  worktreeKey: string,
): boolean {
  if (id === 'panel-close-group') {
    if (closesPairedChat(worktreeKey)) return false;
    const viewModel = getPanelLayoutViewModel(worktreeKey);
    const groupId = viewModel?.activeGroupId;
    if (
      viewModel === null ||
      viewModel === undefined ||
      groupId === null ||
      groupId === undefined ||
      getPanelCommand(id)?.isAvailable(viewModel, worktreeKey) !== true
    )
      return false;
    closePanelGroup(worktreeKey, groupId);
    return true;
  }
  return runSharedPanelCommand(id, worktreeKey);
}

export function selectAdjacentPanelTab(
  worktreeKey: string,
  from: PanelTabLocation,
  direction: 'next' | 'previous',
): boolean {
  return selectSharedAdjacentPanelTab(
    worktreeKey,
    from,
    direction,
    isBotWorkTabHidden,
  );
}

export function closesPairedChat(worktreeKey: string): boolean {
  const [projectId] = worktreeKey.split('/', 1);
  if (!isPairedComputerTask(projectId)) return false;
  const groupId = getPanelLayoutViewModel(worktreeKey)?.activeGroupId;
  if (groupId === null || groupId === undefined) return false;
  return (
    usePanelLayoutStore
      .getState()
      .layouts[worktreeKey]?.groups[groupId]?.tabs.some(
        (tab) => tab.kind === 'chat',
      ) === true
  );
}
