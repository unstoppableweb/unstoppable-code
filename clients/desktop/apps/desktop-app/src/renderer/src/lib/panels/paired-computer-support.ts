import type { PanelKind } from '@canopy/protocol/panels';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { CommandId } from '@/lib/keyboardShortcuts';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import type { ChatState } from '@/stores/chat/state';

/**
 * What a task on another computer can show in this window (CAN-7769), in one
 * place. Every feature below reads or acts on the task's checkout, so it
 * would call this computer with the other computer's ids; each stays off
 * until a stage-2 ticket serves it over Remote Control and turns its row on.
 * The panel grid, the add menu, keyboard shortcuts and the command palette
 * all read this table. The preload's id check (CAN-8065) is the backstop.
 */
export type PairedComputerFeature =
  | 'activity'
  | 'files'
  | 'diff'
  | 'pullRequest'
  | 'terminal'
  | 'scripts'
  | 'browser'
  | 'chatTabs'
  | 'worktrees'
  | 'ledger'
  | 'cost'
  | 'sessionBreakdown';

export interface PairedComputerFeatureSupport {
  /** Whether a task on another computer shows it. */
  readonly supported: boolean;
  /** The panel kinds that render it. */
  readonly panelKinds: readonly PanelKind[];
  /** The commands, as shortcuts and palette entries, that open or drive it. */
  readonly commands: readonly CommandId[];
  /** The stage-2 ticket that turns it on, when there is one. */
  readonly ticket?: string;
}

export const PAIRED_COMPUTER_FEATURES: Readonly<
  Record<PairedComputerFeature, PairedComputerFeatureSupport>
> = {
  // The Activity tab and its cards show the sections the task's scope
  // serves (`activitySectionIds` in paired-computer-scope-capabilities.ts):
  // only what that computer's chats already carry here, never a section
  // that would read this computer's checkout, projects or settings.
  activity: {
    supported: true,
    panelKinds: ['activity-section', 'activity-card'],
    commands: [],
    ticket: 'CAN-7777',
  },
  files: {
    supported: false,
    panelKinds: ['file-explorer', 'change-diagram'],
    commands: ['open-file-search-palette'],
    ticket: 'CAN-7777',
  },
  diff: {
    supported: false,
    panelKinds: ['file-diff'],
    commands: [],
    ticket: 'CAN-7777',
  },
  pullRequest: {
    supported: false,
    panelKinds: [],
    commands: ['open-current-pr'],
    ticket: 'CAN-7778',
  },
  terminal: {
    supported: false,
    panelKinds: ['terminal'],
    commands: ['new-terminal-tab', 'open-terminal'],
    ticket: 'CAN-7779',
  },
  scripts: {
    supported: false,
    panelKinds: [],
    commands: ['open-worktree-scripts', 'open-worktree-hooks'],
  },
  browser: {
    supported: false,
    panelKinds: ['browser'],
    commands: [
      'new-browser-tab',
      'focus-browser-address-bar',
      'browser-history-back',
      'browser-history-forward',
    ],
  },
  // A chat tab is created and archived by the computer that runs it. The
  // panel tab strip's own close (and ⌘/Ctrl+W) only closes this window's
  // view of it.
  chatTabs: {
    supported: false,
    panelKinds: [],
    commands: ['new-chat-tab', 'close-chat-tab'],
    ticket: 'CAN-8567',
  },
  // Worktrees are created on the computer that owns the project.
  worktrees: {
    supported: false,
    panelKinds: [],
    commands: ['new-worktree-current-context'],
  },
  // The Feed, Cost and Session breakdown read this computer's own records,
  // which hold nothing for a task on another computer.
  ledger: {
    supported: false,
    panelKinds: [],
    commands: ['open-ledger-panel'],
  },
  cost: {
    supported: false,
    panelKinds: [],
    commands: ['open-cost-panel'],
  },
  sessionBreakdown: {
    supported: false,
    panelKinds: [],
    commands: ['open-session-breakdown'],
  },
};

const unsupported = Object.values(PAIRED_COMPUTER_FEATURES).filter(
  (feature) => !feature.supported,
);

/** Panel kinds a task on another computer never shows yet. */
export const PAIRED_COMPUTER_HIDDEN_PANEL_KINDS: ReadonlySet<PanelKind> =
  new Set(unsupported.flatMap((feature) => feature.panelKinds));

/** Commands that do nothing for a task on another computer yet. */
export const PAIRED_COMPUTER_BLOCKED_COMMANDS: ReadonlySet<CommandId> = new Set(
  unsupported.flatMap((feature) => feature.commands),
);

/** Whether a task's project id names another computer. */
export function isPairedComputerTask(
  projectId: string | null | undefined,
): boolean {
  return typeof projectId === 'string' && isPairedComputerId(projectId);
}

/** Whether a layout's task is on another computer and hides `kind`. */
export function pairedTaskHidesPanelKind(
  worktreeKey: string,
  kind: PanelKind,
): boolean {
  const [projectId] = worktreeKey.split('/', 1);
  return (
    isPairedComputerTask(projectId) &&
    PAIRED_COMPUTER_HIDDEN_PANEL_KINDS.has(kind)
  );
}

/**
 * Whether `command` does nothing for the task the window shows: it opens or
 * drives a feature a task on another computer doesn't support yet.
 */
export function pairedTaskBlocksCommand(
  command: CommandId,
  projectId: string | null | undefined,
): boolean {
  return (
    isPairedComputerTask(projectId) &&
    PAIRED_COMPUTER_BLOCKED_COMMANDS.has(command)
  );
}

/** The chat store fields that name the task the window shows. */
export type ShownTaskState = Pick<
  ChatState,
  'selectedWorktree' | 'pairedChatSelection'
>;

/**
 * The project id of the task the window shows, whichever computer it is on:
 * the chat store's active chat selection, which holds a task on another
 * computer in `pairedChatSelection` (CAN-8042), not `selectedWorktree`.
 */
export function shownTaskProjectId(state: ShownTaskState): string | null {
  return activeChatSelection(state)?.projectId ?? null;
}

/** Whether `command` does nothing for the task `state` shows. */
export function shownTaskBlocksCommand(
  command: CommandId,
  state: ShownTaskState,
): boolean {
  return pairedTaskBlocksCommand(command, shownTaskProjectId(state));
}

export const PAIRED_COMPUTER_COMMAND_UNAVAILABLE_MESSAGE =
  "This isn't available yet for a task on another computer.";
