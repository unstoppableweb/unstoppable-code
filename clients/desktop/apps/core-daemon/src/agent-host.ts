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

export interface DaemonAgentHostOptions {
  readonly canonicalDataRoot: string;
  /** The rows that selected the host; its writes are admitted against these. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * The daemon's one operation service, the same instance `core.operation.*`
   * serves. A host is composed only where the daemon holds the ledger.
   */
  readonly operations: OperationServicePort;
  /** The build brand's tool namespace for delegation host ports. */
  readonly toolsNamespace?: string;
  /** Process inspector for the mixed-build peer chat writer guard. */
  readonly inspectProcess?: (pid: number) => Promise<PlatformProcessInspection>;
  /**
   * The daemon's Canopy tool server (CAN-9911 A8 8b-2): the host registers
   * each daemon-hosted session's MCP route on it, in process.
   */
  readonly canopyTools?: DaemonCanopyToolRoutes;
}

/**
 * A composed agent host (CAN-6995 S6c). Construction does no I/O: the
 * service's start opens what the host needs, and its stop closes it. The
 * service is named `DAEMON_AGENT_HOST_SERVICE`, so peers read its health
 * under the same check as an unavailable host.
 */
export interface DaemonAgentHost {
  readonly service: RuntimeService;
  readonly modules?: readonly RuntimeModule[];
  /** Composed chat repository once the host starts; undefined before start, after stop, or on non-chat hosts. */
  readonly repository?: () => ChatStateV2Repository | undefined;
  /** Apply a daemon-selected cutoff through the running chat host's scope fence. */
  readonly expireAppAdvisorArchives?: (
    worktreeId: string,
    beforeMs: number,
    checkActive: () => void,
  ) => Promise<void>;
  /** The chat host's delegation transcript port for a scope (CAN-9909 B1); undefined when it may not write one. */
  readonly delegationTranscriptPort?: (
    scope: ChatScopeKey,
  ) => DelegationTranscriptPort | undefined;
  /**
   * A client lease ended (CAN-9199 S27a): the chat host aborts the unclaimed
   * scope deletion fences begun under it.
   */
  readonly clientLeaseEnded?: (leaseId: string) => void;
  /** The chat host's delegation roots (CAN-9908 L2-B3a); closed before brokers. */
  readonly delegationRoots?: DelegationChatRoots;
  /**
   * Runs an unstarted Cowork send rollback exclusively against `scope`'s chat
   * admission and repository mutations (CAN-9912 L6).
   */
  readonly runWithScopeRollback?: <T>(
    scope: ChatScopeKey,
    operation: (
      repository: ChatStateV2Repository,
      pinned: PinnedChatScopeKey,
    ) => Promise<T>,
  ) => Promise<T>;
}

export type CreateDaemonAgentHost = (
  options: DaemonAgentHostOptions,
) => DaemonAgentHost;
