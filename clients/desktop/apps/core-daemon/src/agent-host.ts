import type { ReplySource } from '@canopy/core-runtime/node/chat/reply-wait';
import type {
  PlatformProcessInspection,
  RuntimeModule,
  RuntimeService,
} from '@canopy/core-runtime';
import type { DelegationChatRoots } from '@canopy/core-runtime/node/agent/delegation-actor/chat-root';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatScopeKey,
  PinnedChatScopeKey,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import type { DaemonCanopyToolRoutes } from './canopy-tool-server';
import type { ScheduledChatSend } from './chat-scheduled-send';
import type { DaemonClaudeTerminalInterruptChats } from './chat-host-claude-terminal-launch';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';

export interface DaemonAgentHostOptions {
  readonly canonicalDataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly operations: OperationServicePort;
  readonly toolsNamespace?: string;
  readonly inspectProcess?: (pid: number) => Promise<PlatformProcessInspection>;
  readonly canopyTools?: DaemonCanopyToolRoutes;
}

export interface DaemonAgentHost {
  readonly service: RuntimeService;
  readonly modules?: readonly RuntimeModule[];
  readonly activeChatScopes?: () => readonly ChatScopeKey[];
  readonly isScopeClosing?: (scope: ChatScopeKey) => boolean;
  readonly ownerReady?: () => void;
  readonly repository?: () => ChatStateV2Repository | undefined;
  readonly dispatchingUserMessageId?: (
    target: ChatScopeKey & { readonly chatId: string },
  ) => string | undefined;
  readonly turnState?: NonNullable<DaemonChatTurnOwnership['state']>;
  readonly replySource?: () => ReplySource | undefined;
  readonly scheduledSend?: () => ScheduledChatSend | undefined;
  readonly expireAppAdvisorArchives?: (
    worktreeId: string,
    beforeMs: number,
    checkActive: () => void,
  ) => Promise<void>;
  readonly delegationTranscriptPort?: (
    scope: ChatScopeKey,
  ) => DelegationTranscriptPort | undefined;
  readonly clientLeaseEnded?: (leaseId: string) => void;
  readonly delegationRoots?: DelegationChatRoots;
  readonly runWithScopeRollback?: <T>(
    scope: ChatScopeKey,
    operation: (
      repository: ChatStateV2Repository,
      pinned: PinnedChatScopeKey,
    ) => Promise<T>,
  ) => Promise<T>;
  readonly discardQueuedMessages?: (
    projectId: string,
    assertWanted: () => Promise<void>,
  ) => Promise<void>;
  readonly claudeTerminalInterrupts?: DaemonClaudeTerminalInterruptChats;
  readonly admitScopeWrite?: <T>(
    scope: ChatScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
}

export type CreateDaemonAgentHost = (
  options: DaemonAgentHostOptions,
) => DaemonAgentHost;
