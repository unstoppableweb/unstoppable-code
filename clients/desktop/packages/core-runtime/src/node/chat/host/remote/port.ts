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

export interface CanonicalChatState {
  tabsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
  runtimeByChatId: Record<string, ChatRuntimeState>;
}

export interface ChatTurnOwnershipSnapshot extends Omit<
  TurnAdmissionInputs,
  'callerToken'
> {
  readonly scope: ChatTurnStateScope;
  readonly serviceEpoch: symbol;
  readonly operationEpoch: number;
  readonly backgroundFreshness: 'unknown' | 'reconciling' | 'fresh';
  readonly backgroundWorkRetained?: boolean;
  readonly runtimeBackground?: ChatTurnBackground;
  readonly hostQueuedInputCount: number;
  readonly removalAwaitingSettle: boolean;
}

export type ChatTurnStateHandoffScope = ChatTurnStateScope;

export interface ChatTurnStateHandoffSnapshot {
  readonly key: string;
  readonly identity: number;
  readonly generation: number;
  readonly scope: ChatTurnStateHandoffScope;
  readonly turn: PersistedChatTurnState;
  readonly effects?: readonly ChatTurnEffect[];
  readonly lifecycle?: readonly TurnLifecycleOwnership[];
  readonly turnRecords?: readonly ChatTurnRecord[];
  readonly stageToken?: number;
}

export interface ChatTurnStateScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface TurnAdmissionInputs {
  readonly knowledge: 'unknown' | 'loading' | 'known';
  readonly receipt?: TurnCanonicalView;
  readonly committed?: TurnCanonicalView;
  readonly unacknowledgedLifecycle: readonly TurnLifecycleOwnership[];
  readonly dispatchOwners: readonly TurnOwnershipRecord[];
  readonly stopOwners: readonly TurnOwnershipRecord[];
  readonly callerToken?: symbol;
}

export interface TurnCanonicalView {
  readonly generation: number;
  readonly state: PersistedChatTurnState;
}

export interface TurnLifecycleOwnership {
  readonly turnId: string;
  readonly generation: number;
  readonly transition: 'start' | 'binding' | 'end';
  readonly inputIds: readonly string[];
}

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
