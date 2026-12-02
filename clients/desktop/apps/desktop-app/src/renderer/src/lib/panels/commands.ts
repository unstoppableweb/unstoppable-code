/**
 * Desktop compatibility shim for the shared panel command layer.
 *
 * `satisfies` proves every shared panel command id remains part of the
 * desktop command catalog without widening or casting the shared exports.
 */
import {
  PANEL_COMMANDS as SHARED_PANEL_COMMANDS,
  runPanelCommand as runSharedPanelCommand,
  type PanelCommandId,
} from '@canopy/ui-app/panel-commands';
import type { CommandId } from '@/lib/keyboardShortcuts';
import { isPairedComputerTask } from '@/lib/panels/paired-computer-support';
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
  selectAdjacentPanelTab,
  type PanelCommand,
  type PanelCommandId,
  type PanelShortcutBinding,
} from '@canopy/ui-app/panel-commands';
export { PANEL_COMMANDS };

/**
 * Runs a panel command against a desktop layout. Closing a group drops its
 * chat panels' bindings, which for a task on another computer asks that
 * computer to close the chat; it refuses, and the panel would come back. So
 * Close Group refuses a group holding a chat there (CAN-8568).
 */
export function runPanelCommand(
  id: PanelCommandId,
  worktreeKey: string,
): boolean {
  if (id === 'panel-close-group' && closesPairedChat(worktreeKey)) return false;
  return runSharedPanelCommand(id, worktreeKey);
}

/** Whether Close Group would close a chat of a task on another computer. */
export function closesPairedChat(worktreeKey: string): boolean {
  const [projectId] = worktreeKey.split('/', 1);
  if (!isPairedComputerTask(projectId)) return false;
  const groupId = getPanelLayoutViewModel(worktreeKey)?.activeGroupId;
  if (groupId === null || groupId === undefined) return false;
  return (
    usePanelLayoutStore
      .getState()
      .layouts[
        worktreeKey
      ]?.groups[groupId]?.tabs.some((tab) => tab.kind === 'chat') === true
  );
}
