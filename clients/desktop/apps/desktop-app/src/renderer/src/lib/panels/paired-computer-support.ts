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
  readonly supported: boolean;
  readonly panelKinds: readonly PanelKind[];
  readonly commands: readonly CommandId[];
  readonly ticket?: string;
  readonly servedWhenAnnounced?: string;
}

export const PAIRED_COMPUTER_FEATURES: Readonly<
  Record<PairedComputerFeature, PairedComputerFeatureSupport>
> = {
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
    servedWhenAnnounced: 'pullRequestReads',
  },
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
  newChat: {
    supported: false,
    panelKinds: [],
    commands: ['new-chat-tab'],
    ticket: 'CAN-8567',
    servedWhenAnnounced: 'createChat',
  },
  chatTabs: {
    supported: false,
    panelKinds: [],
    commands: ['close-chat-tab'],
  },
  worktrees: {
    supported: false,
    panelKinds: [],
    commands: ['new-worktree-current-context'],
  },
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

export const PAIRED_COMPUTER_HIDDEN_PANEL_KINDS: ReadonlySet<PanelKind> =
  new Set(
    unsupported
      .filter((feature) => feature.servedWhenAnnounced === undefined)
      .flatMap((feature) => feature.panelKinds),
  );

const PAIRED_COMPUTER_KIND_CAPABILITY = new Map<PanelKind, string>();

export const PAIRED_COMPUTER_BLOCKED_COMMANDS: ReadonlySet<CommandId> = new Set(
  unsupported.flatMap((feature) => feature.commands),
);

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

export function isPairedComputerTask(
  projectId: string | null | undefined,
): boolean {
  return typeof projectId === 'string' && isPairedComputerId(projectId);
}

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

export type ShownTaskState = Pick<
  ChatState,
  'selectedWorktree' | 'pairedChatSelection'
>;

export function shownTaskProjectId(state: ShownTaskState): string | null {
  return activeChatSelection(state)?.projectId ?? null;
}

export function shownTaskBlocksCommand(
  command: CommandId,
  state: ShownTaskState,
): boolean {
  return pairedTaskBlocksCommand(command, shownTaskProjectId(state));
}

export const PAIRED_COMPUTER_COMMAND_UNAVAILABLE_MESSAGE =
  "This isn't available yet for a task on another computer.";
