import type { PanelKind } from '@canopy/protocol/panels';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { CommandId } from '@/lib/keyboardShortcuts';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import {
  pairedComputerHasCapability,
  usePairedComputerConnectionStore,
} from '@/stores/chat/paired-computer/connection-store';
import { isOneWindowEnabled } from '@/stores/oneWindowStore';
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
  | 'newChat'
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
  /**
   * The one-window capability that turns the row on for a computer that is
   * connected and announces it: `newChat`'s, `pullRequest`'s and
   * `terminal`'s.
   */
  readonly servedWhenAnnounced?: string;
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
  // Its pull request shows read-only in Activity where that computer
  // announces `pullRequestReads` (CAN-7778); so does Open current PR, whose
  // link this window validated (CAN-9196). Its Git and GitHub actions come
  // later.
  pullRequest: {
    supported: false,
    panelKinds: [],
    commands: ['open-current-pr'],
    ticket: 'CAN-7778',
    servedWhenAnnounced: 'pullRequestReads',
  },
  // A task's shells on its computer (CAN-7779). An offline computer keeps
  // its open terminal tabs, read-only, through the scope's `terminalPty`;
  // nothing opens a new one until it is back.
  terminal: {
    supported: false,
    panelKinds: ['terminal'],
    commands: ['new-terminal-tab', 'open-terminal'],
    ticket: 'CAN-7779',
    servedWhenAnnounced: 'terminal',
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
  // A capability-conditional row: New chat. The computer that
  // runs the task creates the chat (CAN-8567, over CAN-7907's `createChat`),
  // so ⌘/Ctrl+T and the palette's New chat work for a task whose computer
  // announces `createChat`. An older computer doesn't, and keeps the row off.
  newChat: {
    supported: false,
    panelKinds: [],
    commands: ['new-chat-tab'],
    ticket: 'CAN-8567',
    servedWhenAnnounced: 'createChat',
  },
  // A chat tab is archived by the computer that runs it. The panel tab
  // strip's own close (and ⌘/Ctrl+W) only closes this window's view of it.
  chatTabs: {
    supported: false,
    panelKinds: [],
    commands: ['close-chat-tab'],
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
  new Set(
    unsupported
      .filter((feature) => feature.servedWhenAnnounced === undefined)
      .flatMap((feature) => feature.panelKinds),
  );

/** The capability that serves each capability-conditional panel kind. */
const PAIRED_COMPUTER_KIND_CAPABILITY = new Map<PanelKind, string>();

/**
 * Commands that do nothing for a task on another computer yet, unless that
 * computer announces the capability in {@link PAIRED_COMPUTER_COMMAND_CAPABILITY}.
 */
export const PAIRED_COMPUTER_BLOCKED_COMMANDS: ReadonlySet<CommandId> = new Set(
  unsupported.flatMap((feature) => feature.commands),
);

/** The capability that serves each capability-conditional command. */
const PAIRED_COMPUTER_COMMAND_CAPABILITY = new Map<CommandId, string>();
for (const feature of unsupported)
  if (feature.servedWhenAnnounced !== undefined) {
    for (const command of feature.commands)
      PAIRED_COMPUTER_COMMAND_CAPABILITY.set(
        command,
        feature.servedWhenAnnounced,
      );
    for (const kind of feature.panelKinds)
      PAIRED_COMPUTER_KIND_CAPABILITY.set(kind, feature.servedWhenAnnounced);
  }

/** Whether the task's computer is connected and announces `capability`. */
function pairedComputerServes(projectId: string, capability: string): boolean {
  return (
    isOneWindowEnabled() &&
    pairedComputerHasCapability(
      usePairedComputerConnectionStore.getState(),
      projectId,
      capability,
    )
  );
}

/** Whether a task's project id names another computer. */
export function isPairedComputerTask(
  projectId: string | null | undefined,
): boolean {
  return typeof projectId === 'string' && isPairedComputerId(projectId);
}

/**
 * Whether a layout's task is on another computer and hides `kind` from its
 * pickers: a kind it never shows yet, or one its computer serves only while
 * connected and announcing it.
 */
export function pairedTaskHidesPanelKind(
  worktreeKey: string,
  kind: PanelKind,
): boolean {
  const [projectId = ''] = worktreeKey.split('/', 1);
  if (!isPairedComputerTask(projectId)) return false;
  const capability = PAIRED_COMPUTER_KIND_CAPABILITY.get(kind);
  return capability === undefined
    ? PAIRED_COMPUTER_HIDDEN_PANEL_KINDS.has(kind)
    : !pairedComputerServes(projectId, capability);
}

/**
 * Whether `command` does nothing for the task the window shows: it opens or
 * drives a feature a task on another computer doesn't support yet, or one
 * that computer serves only when it announces it and hasn't.
 */
export function pairedTaskBlocksCommand(
  command: CommandId,
  projectId: string | null | undefined,
): boolean {
  if (
    !isPairedComputerTask(projectId) ||
    !PAIRED_COMPUTER_BLOCKED_COMMANDS.has(command)
  )
    return false;
  const capability = PAIRED_COMPUTER_COMMAND_CAPABILITY.get(command);
  return (
    capability === undefined ||
    typeof projectId !== 'string' ||
    !pairedComputerServes(projectId, capability)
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
