import type {
  ArchivedChatsFile,
  ChatCoreMutation,
  ChatRuntimeState,
  ChatTabSettingsPatch,
  ChatTabsFile,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/agent-transcript/chat-state/types';
import type {
  ChatTurnBackground,
  ChatTurnEffect,
  ChatTurnRecord,
  PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { remotePortState } from './port-state';

// from apps/desktop-app/src/main/services/chat-state-reducer.ts:CanonicalChatState
export interface CanonicalChatState {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

// from apps/desktop-app/src/main/services/chat-turn-ownership.ts:ChatTurnOwnershipSnapshot
export interface ChatTurnOwnershipSnapshot extends Omit<
  TurnAdmissionInputs,
  'callerToken'
> {
  readonly scope: ChatTurnStateScope;
  /** Changes when the state service is replaced; generations are local to it. */
  readonly serviceEpoch: symbol;
  /** Monotonic within this aggregate/scope, including after reset and rebind. */
  readonly operationEpoch: number;
  /** Disk background is not proof that a runtime survived a cold restart. */
  readonly backgroundFreshness: 'unknown' | 'reconciling' | 'fresh';
  /** A known live background owner is retained across reconciliation. */
  readonly backgroundWorkRetained?: boolean;
  /** Latest active-runtime background observation, distinct from persistence. */
  readonly runtimeBackground?: ChatTurnBackground;
  readonly hostQueuedInputCount: number;
  readonly removalAwaitingSettle: boolean;
}

// from apps/desktop-app/src/main/services/chat-turn-state-handoff.ts:ChatTurnStateHandoffScope
export type ChatTurnStateHandoffScope = ChatTurnStateScope;

// from apps/desktop-app/src/main/services/chat-turn-state-handoff.ts:ChatTurnStateHandoffSnapshot
export interface ChatTurnStateHandoffSnapshot {
  readonly key: string;
  readonly identity: number;
  readonly generation: number;
  readonly scope: ChatTurnStateHandoffScope;
  readonly turn: PersistedChatTurnState;
  /** Ordered, unacknowledged effects through this snapshot's generation. */
  readonly effects?: readonly ChatTurnEffect[];
  readonly lifecycle?: readonly TurnLifecycleOwnership[];
  /** Latest retained record per T, including intermediate executions. */
  readonly turnRecords?: readonly ChatTurnRecord[];
  /** Set on a staged Stop's snapshot; only that exact stage may adopt it. */
  readonly stageToken?: number;
}

// from apps/desktop-app/src/main/services/chat-turn-state-handoff.ts:ChatTurnStateScope
export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnAdmissionInputs
export interface TurnAdmissionInputs {
  readonly knowledge: 'unknown' | 'loading' | 'known';
  readonly receipt?: TurnCanonicalView;
  readonly committed?: TurnCanonicalView;
  readonly unacknowledgedLifecycle: readonly TurnLifecycleOwnership[];
  readonly dispatchOwners: readonly TurnOwnershipRecord[];
  readonly stopOwners: readonly TurnOwnershipRecord[];
  /** Exempts only this host reservation, never canonical or lifecycle ownership. */
  readonly callerToken?: symbol;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnCanonicalView
export interface TurnCanonicalView {
  readonly generation: number;
  readonly state: PersistedChatTurnState;
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnLifecycleOwnership
export interface TurnLifecycleOwnership {
  readonly turnId: string;
  readonly generation: number;
  readonly transition: 'start' | 'binding' | 'end';
  readonly inputIds: readonly string[];
}

// from apps/desktop-app/src/main/services/chat-turn-phase.ts:TurnOwnershipRecord
export interface TurnOwnershipRecord {
  readonly kind: 'dispatch' | 'stop';
  readonly token: symbol;
  readonly userMessageId?: string;
  readonly turnId?: string;
  readonly operationEpoch: number;
  readonly reason: 'awaiting-start' | 'awaiting-commit';
}

export interface RemotePort {
  readonly autoMovesStartingChat: (tab: PersistedChatTab) => boolean;
  readonly chatTabHasStarted: (tab: PersistedChatTab) => boolean;
  readonly remoteAutoTurnOnRefusal: (
    tab: PersistedChatTab | undefined,
  ) => string | null;
  readonly remoteModesRefusal: (
    tab: PersistedChatTab,
    patch: ChatTabSettingsPatch,
    terminalRuns: boolean,
  ) => string | null;
  readonly remotePlanApprovalRefusal: (
    tab: PersistedChatTab,
    patch: ChatTabSettingsPatch,
  ) => string | null;
  readonly remoteAnswerTurn: (
    runtime: ChatRuntimeState | undefined,
  ) => Pick<PersistedPendingQuestion, 'remoteAnswerTurnId'>;
  readonly applyTurnEffects: (
    current: CanonicalChatState,
    mutations: ChatCoreMutation[],
    snapshot: ChatTurnStateHandoffSnapshot,
    options?: { skipUnplaceable?: boolean },
  ) => string[];
  readonly projectTurnRuntime: (
    previous: ChatRuntimeState | undefined,
    turn: PersistedChatTurnState,
    ownership: ChatTurnOwnershipSnapshot,
  ) => ChatRuntimeState;
  readonly snapshotTimerRows: (
    mutations: readonly ChatCoreMutation[],
    snapshot: ChatTurnStateHandoffSnapshot,
  ) => PersistedChatMessage[];
}

export const REMOTE_PORT_MEMBERS = [
  'autoMovesStartingChat',
  'chatTabHasStarted',
  'remoteAutoTurnOnRefusal',
  'remoteModesRefusal',
  'remotePlanApprovalRefusal',
  'remoteAnswerTurn',
  'applyTurnEffects',
  'projectTurnRuntime',
  'snapshotTimerRows',
] as const satisfies readonly (keyof RemotePort)[];

export type RemotePortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<RemotePort, typeof REMOTE_PORT_MEMBERS>
>;

export class RemotePortUnavailableError extends Error {
  readonly code = 'chat_host_remote_port_unavailable';

  constructor() {
    super('No remote port is installed for chat');
    this.name = 'RemotePortUnavailableError';
  }
}

export class RemotePortConflictError extends Error {
  readonly code = 'chat_host_remote_port_conflict';

  constructor() {
    super('A different remote port is already installed for chat');
    this.name = 'RemotePortConflictError';
  }
}

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installRemotePort(port: RemotePort): () => void {
  return installIntoChatSlot(remotePortState, port, {
    conflict: () => new RemotePortConflictError(),
  });
}

function installedRemotePort(): RemotePort {
  const port = remotePortState.installed;
  if (port === undefined) throw new RemotePortUnavailableError();
  return port;
}

export function autoMovesStartingChat(tab: PersistedChatTab): boolean {
  return installedRemotePort().autoMovesStartingChat(tab);
}

export function chatTabHasStarted(tab: PersistedChatTab): boolean {
  return installedRemotePort().chatTabHasStarted(tab);
}

export function remoteAutoTurnOnRefusal(
  tab: PersistedChatTab | undefined,
): string | null {
  return installedRemotePort().remoteAutoTurnOnRefusal(tab);
}

export function remoteModesRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
  terminalRuns: boolean,
): string | null {
  return installedRemotePort().remoteModesRefusal(tab, patch, terminalRuns);
}

export function remotePlanApprovalRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
): string | null {
  return installedRemotePort().remotePlanApprovalRefusal(tab, patch);
}

export function remoteAnswerTurn(
  runtime: ChatRuntimeState | undefined,
): Pick<PersistedPendingQuestion, 'remoteAnswerTurnId'> {
  return installedRemotePort().remoteAnswerTurn(runtime);
}

export function applyTurnEffects(
  current: CanonicalChatState,
  mutations: ChatCoreMutation[],
  snapshot: ChatTurnStateHandoffSnapshot,
  options?: { skipUnplaceable?: boolean },
): string[] {
  return installedRemotePort().applyTurnEffects(
    current,
    mutations,
    snapshot,
    options,
  );
}

export function projectTurnRuntime(
  previous: ChatRuntimeState | undefined,
  turn: PersistedChatTurnState,
  ownership: ChatTurnOwnershipSnapshot,
): ChatRuntimeState {
  return installedRemotePort().projectTurnRuntime(previous, turn, ownership);
}

export function snapshotTimerRows(
  mutations: readonly ChatCoreMutation[],
  snapshot: ChatTurnStateHandoffSnapshot,
): PersistedChatMessage[] {
  return installedRemotePort().snapshotTimerRows(mutations, snapshot);
}
