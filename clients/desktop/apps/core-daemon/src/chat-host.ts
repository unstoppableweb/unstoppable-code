import {
  createBotChatReadsModule,
  BOT_CHAT_READS,
} from './chat-host-bot-reads';
import type {
  CanopyHandlerContext,
  CoreEventRecord,
  EventJournal,
  PlatformProcessInspection,
  RuntimeHealthCheck,
  RuntimeModule,
} from '@canopy/core-runtime';

import {
  CORE_AGENT_SUBAGENT_RUN_KIND,
  CORE_CHAT_TURN_RUN_KIND,
  CoreChatTurnRuns,
  CoreSubagentRuns,
  WORKER_AGENT_SUBAGENT_RUN,
  WORKER_AGENT_TURN_RUN,
  quitAgentHost,
  type AgentHostQuitResult,
  type InterruptedChatRecorder,
} from '@canopy/core-runtime/node/agent/turns';
import type { ChatQueueService } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  ChatStateV2Repository,
  type ChatStateV2RepositoryOptions,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatScopeKey,
  PinnedChatScopeKey,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import { StoppedTurnResumeService } from '@canopy/core-runtime/node/chat/state/services/stopped-turn-resume-service';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import { CanopyOperationError } from '@canopy/core-runtime';

import type {
  CreateDaemonAgentHost,
  DaemonAgentHost,
  DaemonAgentHostOptions,
} from './agent-host';
import { DAEMON_AGENT_HOST_SERVICE } from './agent-host-health';
import type { DaemonChatBotArchiveStates } from './chat-bot-archive-state';
import { createDaemonChatLiveSessions } from './chat-live-sessions';
import {
  createDaemonChatTurnLaunchModule,
  DAEMON_CHAT_TURN_LAUNCH_OPERATIONS,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';
import {
  DAEMON_CHAT_ARCHIVE_OPERATIONS,
  type DaemonChatArchivePorts,
} from './chat-host-archive';
import {
  createDaemonChatTurnFrameSink,
  type DaemonChatTurnFrameSink,
} from './chat-host-frames';
import { CORE_SEARCH_INDEX_CHANGED_EVENT } from '@canopy/protocol/canopy-core';
import {
  DaemonChatPortsInUseError,
  installDaemonChatHostPorts,
  readDaemonDelegationRecordMetadata,
} from './chat-host-ports';
import {
  createDaemonChatEvents,
  createDaemonChatEventsModule,
  DAEMON_CHAT_EVENTS_OPERATIONS,
  type DaemonChatEvents,
} from './chat-host-events';
import {
  createDaemonChatLifecycleModule,
  DAEMON_CHAT_LIFECYCLE_OPERATIONS,
} from './chat-host-lifecycle';
import type { DaemonChatModelChangeHooks } from './chat-host-model-change-hooks';
import {
  createDaemonInterruptedChatRecorder,
  reconcileDaemonChatHostOnStart,
} from './chat-host-reconcile';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  createDaemonChatSessionModule,
  DAEMON_CHAT_SESSION_OPERATIONS,
  type DaemonChatLiveSessions,
  type DaemonChatTransientRetries,
} from './chat-host-sessions';
import { createDaemonChatSteer } from './chat-host-steer';
import { DelegationChatRoots } from '@canopy/core-runtime/node/agent/delegation-actor/chat-root';
import type { DaemonChatResetCheckoutsSeam } from './chat-host-reset';
import { createMcpRefRewriteModule } from './chat-host-mcp-refs';
import {
  createDaemonChatBotDecisionModule,
  DAEMON_CHAT_BOT_DECISION_OPERATIONS,
} from './chat-host-bot-decision';
import {
  createDaemonChatIngestModule,
  DAEMON_CHAT_INGEST_OPERATIONS,
} from './chat-host-ingest';
import {
  createDaemonChatTerminalTranscriptModule,
  DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS,
} from './chat-host-terminal-transcript';
import {
  createDaemonChatClaudeTerminalLaunchModule,
  DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_OPERATIONS,
} from './chat-host-claude-terminal-launch';
import {
  createDaemonChatQuestionWaits,
  type DaemonChatQuestionWaitsAdapter,
} from './chat-host-question-waits';
import {
  createDaemonChatLiveTurnModule,
  DAEMON_CHAT_LIVE_TURN_OPERATIONS,
  type DaemonChatQuestionWaits,
  type DaemonChatTurnResumeLauncher,
} from './chat-host-live-turns';
import {
  createDaemonChatMessagingModule,
  DAEMON_CHAT_MESSAGING_OPERATIONS,
  type DaemonChatInternalSend,
} from './chat-host-messaging';
import {
  createDaemonChatTransientRetries,
  withDaemonRetryUserSends,
  type DaemonChatTransientRetryHost,
  type DaemonChatTransientRetryHostOptions,
} from './chat-host-transient-retry';
import {
  createDaemonChatCommandFingerprints,
  createDaemonChatQueueModule,
  createDaemonChatQueueService,
  DAEMON_CHAT_QUEUE_OPERATIONS,
  DAEMON_CHAT_QUEUE_QUERIES,
  type DaemonChatQueueExecutionSeam,
  type DaemonChatQueueHandle,
  type DaemonChatQueueServiceOptions,
  cancelHostMessages,
  discardStoredScopeQueue,
  enqueueHostMessage,
  isHostDelivery,
  withScopeLoadAdmissionRejection,
} from './chat-host-queue';
import {
  createDaemonChatQueueExecution,
  createDaemonChatTurnResumeLauncher,
  withDaemonChatResumeOffers,
} from './chat-host-turn-bindings';
import {
  createDaemonChatReadsModule,
  DAEMON_CHAT_READ_OPERATIONS,
} from './chat-host-reads';
import {
  ChatScopeFenceRegistry,
  type ChatScopeQueueDeletion,
  ChatScopeQueueDiscardUncertainError,
  chatScopeDeletingError,
  chatScopeStorageIdentity,
  createDaemonChatScopeModule,
  expireAdvisorScope,
  isRetiringWorkEntry,
  DAEMON_CHAT_SCOPE_OPERATIONS,
  wrapChatModuleWithScopeAdmission,
} from './chat-host-scope';
import {
  createDaemonChatContentReadsModule,
  DAEMON_CHAT_CONTENT_READ_OPERATIONS,
} from './chat-host-reads-content';
import { daemonBotStorageAuthority } from './chat-repository-port';
import { createDaemonDelegationTranscriptPort } from './chat-host-delegation-transcript-port';
import type { DaemonLiveShareQuotes } from './chat-live-share-quotes';
import {
  createDaemonChatSearchEngine,
  createDaemonChatSearchModule,
  DAEMON_CHAT_SEARCH_OPERATIONS,
  type DaemonChatSearchEngine,
} from './chat-host-search';
import {
  createDaemonChatLocalWorker,
  createRefusingDaemonAgentRunWorkers,
  type CreateDaemonAgentRunWorkers,
  type DaemonAgentRunWorkers,
  type DaemonChatLocalWorker,
} from './chat-host-turns';
import {
  createDaemonChatTurnCancelModule,
  DAEMON_CHAT_TURN_CANCEL_OPERATIONS,
} from './chat-host-turn-cancel';
import {
  checkDaemonChatWriterAuthority,
  type DaemonChatWriterAuthority,
} from './chat-writer-authority';
import {
  createDaemonChatTurnOwnership,
  type DaemonChatTurnOwnership,
} from './chat-turn-ownership';
import { DAEMON_OPERATION_LEDGER_SERVICE } from './operation-ledger-health';
import type { TurnModelPolicyIsBlocked } from '@canopy/core-runtime/node/agent/turn-model-policy';

/**
 * What the daemon chat host runs on (CAN-6995 C1/C3, CAN-9199 S11b). Each
 * seam is a plain object, so a test or a spawned core's fixture module can
 * supply it.
 */
export interface DaemonChatHostSeams {
  /**
   * The provider workers from the agent host child, created once in the
   * host's start. The single injection point the agent host lane fills;
   * until then every run refuses with `worker.agent.runLaunchUnavailable`.
   */
  readonly agentRuns: CreateDaemonAgentRunWorkers;
  readonly suspendDelegation?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['suspendDelegation'];
  readonly approvalRevision?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['approvalRevision'];
  /** The mode a live run has now, from the worker that applies it. */
  readonly liveApprovalMode?: Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['liveApprovalMode'];
  /**
   * Where a quit records the chats it interrupted.
   * `DAEMON_CHAT_REPOSITORY_INTERRUPTIONS` records them in the host's own
   * chat storage (CAN-9199 B2-A).
   */
  readonly interruptions: InterruptedChatRecorder;
  /**
   * Whether the host reconciles interrupted turns when it starts: `on_start`
   * settles, before the host serves, each chat a turn left running in the
   * scopes of turn runs the ledger found unfinished (CAN-9199 B2-A). It
   * writes only when the daemon owns chat storage.
   */
  readonly reconciliation: 'on_start' | 'off';
  /**
   * The daemon's one `core.events` journal, where the host's turn frame
   * sink publishes each frame live. Without it no frame is published, and
   * the sink says so in every result.
   */
  readonly events?: EventJournal<CoreEventRecord>;
  /** Test seam for the mixed-build peer chat writer guard. */
  readonly checkWriterAuthority?: () => Promise<DaemonChatWriterAuthority>;
  /** Repository tuning options (for example format 4 and R0 boundary seams). */
  readonly repositoryOptions?: Partial<
    Pick<
      ChatStateV2RepositoryOptions,
      | 'enableFormat4'
      | 'deltaJournalOnBoundary'
      | 'deltaJournalIdleCheckpointMs'
      | 'deltaJournalIncrementalStreamMetadata'
      | 'now'
    >
  >;
  /** Failures no caller sees (a quit's record or stop, a run's finish). */
  readonly onError?: (error: unknown, context: string) => void;
  /**
   * The archive host ports (CAN-9199 S23). Production composes none: agent
   * secrets live in Electron main, so a close that archives refuses.
   */
  readonly archive?: DaemonChatArchivePorts;
  /** Owner-channel hooks for `chat.set_model` (CAN-9908). */
  readonly modelChangeHooks?: DaemonChatModelChangeHooks;
  /**
   * The question waits of daemon-hosted turns (CAN-9909 8-C `session.ui`).
   * Absent, a host with turn attempts binds its own runs (L2-Q1); else a
   * synchronous answer is `invalidState` (D7) and nothing settles.
   */
  readonly questionWaits?: DaemonChatQuestionWaits;
  /**
   * Starts a resumed turn (CAN-9909 8-C turn launch). Absent, a host with
   * turn attempts composes it over them (CAN-9199 L2-1'); otherwise a resume
   * the daemon offered fails retryably and keeps its offer.
   */
  readonly launchResume?: DaemonChatTurnResumeLauncher;
  /**
   * Live provider sessions (CAN-9909 8-C C/D): session reads, destroy, and
   * the live side of model, settings and approval changes (CAN-9199 B2-B).
   * Absent, a host with turn attempts composes them over the attempt store
   * (D5c-L); otherwise each refuses `execution_uncomposed`.
   */
  readonly liveSessions?: DaemonChatLiveSessions;
  /**
   * Transient-error retries of daemon-hosted turns. Absent, a host with turn
   * attempts composes its own scheduler (CAN-9908,
   * `chat-host-transient-retry.ts`); otherwise the snapshot is empty.
   */
  readonly transientRetry?: DaemonChatTransientRetries;
  /**
   * CAN-9908: the person's `autoRetryTransientErrorsChats` preference, as
   * the composed retries read it before each retry. Absent, none runs.
   */
  readonly autoRetryTransientErrors?: () => Promise<boolean>;
  /**
   * CAN-9908: subscribes to the daemon session-event hub's admitted retry
   * signals (its own turns'), which the composed retries ingest.
   */
  readonly retrySignals?: (
    listener: Pick<
      DaemonChatTransientRetryHost,
      'ingest' | 'stopForwarded' | 'idle'
    >,
  ) => () => void;
  /** CAN-9908: the composed retries' timers and delays; tests inject them. */
  readonly transientRetryTiming?: Pick<
    DaemonChatTransientRetryHostOptions,
    'clock' | 'policy' | 'newUserMessageId'
  >;
  /**
   * The worktree checkouts and Git steps a chat reset restores through
   * (CAN-9199 B3-E). The default seams compose none: a reset refuses
   * `execution_uncomposed`. The daemon's composed block passes the recorded
   * Git hosts' checkouts (CAN-9909 D5c-R); a reset still needs live sessions
   * for its turn guard.
   */
  readonly resetCheckouts?: DaemonChatResetCheckoutsSeam;
  /**
   * The scopes' file-root catalog for file tabs (CAN-9199 B2-B); the daemon
   * composes its `worker.filesystem` catalog. Without it a file reference
   * refuses and only an empty file tab is created.
   */
  readonly fileRoots?: DaemonChatFileRoots;
  /**
   * The chat turn attempts (CAN-9909 8-C S31b + D2): the only path that may
   * start a daemon chat turn. Without them (or `turnAttemptsFrom`) a standard
   * send keeps its `turnDispatch: 'failed'` end.
   */
  readonly turnAttempts?: DaemonChatTurnAttempts;
  /**
   * D5a: builds the turn attempts over this host's repository, once, at
   * composition. `daemon.ts` passes it only inside the block every agent
   * namespace row gates; `DAEMON_CHAT_HOST_SEAMS` composes none.
   */
  readonly turnAttemptsFrom?: (host: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    /** D3 wiring: the turn ownership this host's queue admits by. */
    readonly ownership: DaemonChatTurnOwnership;
    /** CAN-9909: this host's turn runs, where a handed-off run is steered. */
    readonly getTurns: () => CoreChatTurnRuns | undefined;
    /** This host's live sessions, which compose over these attempts. */
    readonly getLiveSessions: () => DaemonChatLiveSessions | undefined;
    /** Counts and logs a failure the host recovers from; never throws. */
    readonly onError: (error: unknown, context: string) => void;
  }) => DaemonChatTurnAttempts;
  /**
   * Bot archive states (CAN-9909 8-C D5a, Ruling 09:03 OQ-10): `daemon.ts`
   * composes the daemon Bot registry's. Nothing in the host reads it yet; the
   * queue drain will refuse a Bot chat in any state but `active` (OQ-11).
   */
  readonly botArchiveState?: DaemonChatBotArchiveStates;
  /**
   * CAN-10172: the daemon's live share comments. A standard send quoting one
   * (Attach to prompt) is admitted only when it is in this chat's own store;
   * without them such a send is refused. `daemon.ts` passes the same store
   * to the turn attempts, whose launch resolves the quote by id.
   */
  readonly liveShareQuotes?: DaemonLiveShareQuotes;
  /**
   * CAN-9909 S4-MP: the shared organization model-policy check for daemon
   * turns and steers (`helper.policy.check`). L2 A2c consumes this seam for
   * steer pre-claim eligibility.
   */
  readonly isModelBlocked?: TurnModelPolicyIsBlocked;
}

/** A quit's interruption record when no chat owner channel is composed. */
export const DAEMON_CHAT_OWNER_UNAVAILABLE = 'core.chat.ownerUnavailable';

/**
 * The recorder of a daemon with no chat owner channel: every record fails,
 * so a quit takes the `abandon` path and keeps each turn's running marker
 * for the next start's reconciliation.
 */
export const ownerUnavailableInterruptedChatRecorder: InterruptedChatRecorder =
  {
    record: () =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          code: DAEMON_CHAT_OWNER_UNAVAILABLE,
          message:
            'No chat owner channel is connected, so the interrupted chats were not recorded.',
          retry: { kind: 'never' },
        }),
      ),
  };

/**
 * Records a quit's interrupted chats in the host's own chat storage, never
 * Electron's `usage_limited_chats`; refused unless the daemon owns chat
 * storage, so the quit then takes the `abandon` path (CAN-9199 B2-A).
 */
export const DAEMON_CHAT_REPOSITORY_INTERRUPTIONS: InterruptedChatRecorder = {
  record: (turns) => ownerUnavailableInterruptedChatRecorder.record(turns),
};

/**
 * This build's production seams. The quit record and start reconciliation
 * stay off until the L3 chat-row flip turns them on (Ruling 17:58 Q5), with
 * `DAEMON_CHAT_REPOSITORY_INTERRUPTIONS` and `reconciliation: 'on_start'`.
 */
export const DAEMON_CHAT_HOST_SEAMS: DaemonChatHostSeams = {
  agentRuns: createRefusingDaemonAgentRunWorkers,
  interruptions: ownerUnavailableInterruptedChatRecorder,
  reconciliation: 'off',
};

/**
 * Why a chat host refused to compose or has not started yet. Additive:
 * each reason names what prevented composition.
 */
export const DAEMON_CHAT_HOST_UNAVAILABLE_REASONS = [
  /** The chat host service has not started yet. */
  'chat_state_not_composed',
  /** `on_start` reconciliation is not yet implemented on the daemon chat host. */
  'reconciliation_unavailable',
  /** Another daemon in this process already holds the chat host ports. */
  'chat_ports_in_use',
  /** A live non-daemon peer on this data root lacks `chatsOwner: 'daemon'`. */
  'peer_chat_writer',
] as const;

export type DaemonChatHostUnavailableReason =
  (typeof DAEMON_CHAT_HOST_UNAVAILABLE_REASONS)[number];

const MESSAGES: Record<DaemonChatHostUnavailableReason, string> = {
  chat_state_not_composed:
    'The chat host has not started yet and serves no chat operations.',
  reconciliation_unavailable:
    'The chat host is set to reconcile interrupted turns at start, which is not yet served, so it composed nothing.',
  chat_ports_in_use:
    'Another daemon in this process holds the chat host ports, so this chat host composed nothing.',
  peer_chat_writer:
    'Another live process on this data root may still write chats, so this chat host composed nothing.',
};

/** The ledger kinds a composed host registers, sorted. */
export const DAEMON_CHAT_HOST_SERVED_KINDS: readonly string[] = [
  CORE_AGENT_SUBAGENT_RUN_KIND,
  CORE_CHAT_TURN_RUN_KIND,
  WORKER_AGENT_SUBAGENT_RUN,
  WORKER_AGENT_TURN_RUN,
].sort();

/** Every ledger kind and protocol operation a composed chat host serves, sorted. */
export const DAEMON_CHAT_HOST_SERVED: readonly string[] = [
  ...DAEMON_CHAT_HOST_SERVED_KINDS,
  ...DAEMON_CHAT_ARCHIVE_OPERATIONS,
  ...DAEMON_CHAT_LIFECYCLE_OPERATIONS,
  ...DAEMON_CHAT_LIVE_TURN_OPERATIONS,
  ...DAEMON_CHAT_MESSAGING_OPERATIONS,
  ...DAEMON_CHAT_QUEUE_OPERATIONS,
  ...DAEMON_CHAT_QUEUE_QUERIES,
  ...BOT_CHAT_READS,
  ...DAEMON_CHAT_READ_OPERATIONS,
  ...DAEMON_CHAT_CONTENT_READ_OPERATIONS,
  ...DAEMON_CHAT_SEARCH_OPERATIONS,
  ...DAEMON_CHAT_SCOPE_OPERATIONS,
  ...DAEMON_CHAT_SESSION_OPERATIONS,
  ...DAEMON_CHAT_BOT_DECISION_OPERATIONS,
  'core.catalog.mcpServer.refs.rewriteScope',
  ...DAEMON_CHAT_INGEST_OPERATIONS,
  ...DAEMON_CHAT_TERMINAL_TRANSCRIPT_OPERATIONS,
  ...DAEMON_CHAT_CLAUDE_TERMINAL_LAUNCH_OPERATIONS,
  ...DAEMON_CHAT_TURN_CANCEL_OPERATIONS,
  ...DAEMON_CHAT_TURN_LAUNCH_OPERATIONS,
  ...DAEMON_CHAT_EVENTS_OPERATIONS,
].sort();

interface ComposedChatHost {
  readonly turns: CoreChatTurnRuns;
  readonly subagents: CoreSubagentRuns;
  readonly localWorker: DaemonChatLocalWorker;
  readonly workers: DaemonAgentRunWorkers;
  readonly frames: DaemonChatTurnFrameSink;
  readonly repository: ChatStateV2Repository;
  readonly fences: ChatScopeFenceRegistry;
  readonly queue: DaemonChatQueueHandle;
  readonly search: DaemonChatSearchEngine;
  readonly events: DaemonChatEvents;
  readonly unsubscribeChildSearch: () => void;
  readonly releasePorts: () => void;
}

/**
 * The operation services a chat host composed on. Each engine registers its
 * ledger domains once per service, and a second registration throws, so a
 * second host on the same service refuses to start instead.
 */
const composedOn = new WeakSet<OperationServicePort>();

/** The quit order's requester in the ledger's cancel records. */
const QUIT_REQUESTED_BY = DAEMON_AGENT_HOST_SERVICE;

/**
 * CAN-9199 CQ-2c-0: throws unless the scope still resolves to the storage its
 * deletion fence froze.
 */
function assertSameStorage(
  scope: { readonly projectId: string; readonly worktreeId: string },
  storageIdentity: string,
): void {
  if (chatScopeStorageIdentity(scope) !== storageIdentity)
    throw new Error('The chat scope no longer resolves to its fenced storage');
}

function compose(
  options: DaemonAgentHostOptions,
  seams: DaemonChatHostSeams,
  onError: (error: unknown, context: string) => void,
  releasePorts: () => void,
  ownership: DaemonChatTurnOwnership | undefined,
  execution?: DaemonChatQueueExecutionSeam,
  steer?: DaemonChatQueueServiceOptions['steer'],
  isDelegationDeliveryActive?: DaemonChatQueueServiceOptions['isDelegationDeliveryActive'],
  retries?: DaemonChatTransientRetryHost,
): ComposedChatHost {
  const { operations } = options;
  if (composedOn.has(operations))
    throw new Error(
      `Service ${DAEMON_AGENT_HOST_SERVICE} failed to start: a chat host already runs on this operation service.`,
    );
  const searchRef: { current: DaemonChatSearchEngine | null } = {
    current: null,
  };
  // CAN-9199 S26: every published commit is a `core.chat.events` batch.
  const events = createDaemonChatEvents({ onError });
  // CAN-9199 CQ-1: set once the queue below composes over this repository.
  const queueRef: { current: ChatQueueService | null } = { current: null };
  const repository = new ChatStateV2Repository({
    now: seams.repositoryOptions?.now,
    enableFormat4: seams.repositoryOptions?.enableFormat4 ?? true,
    deltaJournalIncrementalStreamMetadata:
      seams.repositoryOptions?.deltaJournalIncrementalStreamMetadata ?? true,
    deltaJournalOnBoundary: seams.repositoryOptions?.deltaJournalOnBoundary,
    deltaJournalIdleCheckpointMs:
      seams.repositoryOptions?.deltaJournalIdleCheckpointMs,
    delegationReadMetadata: readDaemonDelegationRecordMetadata,
    format4Promotion: (): boolean => false,
    isRetiringWorkEntry: (scope): Promise<boolean> =>
      isRetiringWorkEntry(options.canonicalDataRoot, scope),
    // As desktop does: a scope whose queue still holds rows stays loaded,
    // so an idle unload never drops a row the queue has not settled.
    hasLiveDependency: (scope): boolean =>
      (queueRef.current?.getWorktreeSnapshots(scope.projectId, scope.worktreeId)
        .length ?? 0) > 0,
    writerPrincipal: 'daemon',
    ownershipRows: options.ownership,
    onCommit: (commit): void => {
      // Close, archive and delete all remove the live tab. Cancel on the
      // committed removal, including signals still reading the old chat.
      if (retries)
        for (const mutation of commit.record.mutations)
          if (mutation.type === 'tab.removed')
            retries.cancel({
              projectId: commit.projectId,
              worktreeId: commit.worktreeId,
              chatId: mutation.tabId,
              reason: 'tab-removed',
            });
      void searchRef.current?.indexCommit(commit);
      events.publish(commit);
    },
  });
  const search = createDaemonChatSearchEngine({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => repository,
    // #13487 review run 1: a scope's rows hide while its deletion is fenced.
    isScopeFenced: (scope) => fences.isFenced(scope),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    // CAN-9199 B1: the custom Bots the index covers, from the same registry
    // view the Bot storage guard reads.
    customBotProjectIds: () =>
      daemonBotStorageAuthority(
        options.canonicalDataRoot,
      ).customBotProjectIds(),
    // CAN-9199 B2: Electron main relays this to its windows as the palette's
    // chat-search-updated notice.
    onIndexChanged: (indexRevision) =>
      seams.events?.append({
        name: CORE_SEARCH_INDEX_CHANGED_EVENT,
        scope: {},
        occurredAt: new Date().toISOString(),
        payload: { indexRevision },
      }),
  });
  searchRef.current = search;
  // CAN-9199 B1: the daemon, once the index's writer, deletes the builds
  // before schema 12 at start, as main's startup purge did.
  void search
    .purgeLegacyIndex()
    .catch((error: unknown) => onError(error, 'chat-host:legacy-search-purge'));
  const queue = createDaemonChatQueueService({
    repository,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    ...(ownership && { ownership: ownership.port }),
    ...(execution && { execution }),
    ...(steer && { steer }),
    // CAN-9908 L2-B3a: a root's delivery is held, never dispatched (B3a-1a).
    ...(isDelegationDeliveryActive && {
      isDelegationDeliveryActive,
      holdsHostDelivery: isHostDelivery,
    }),
  });
  queueRef.current = queue.service;
  const unsubscribeChildSearch = repository.subscribeChildSearchDirty(
    (event) => {
      void search.indexChildSearchDirty(event);
    },
  );
  const frames = createDaemonChatTurnFrameSink({
    ...(seams.events && { journal: seams.events }),
  });
  // CAN-9199 S27a: the scope deletion fences over this repository, keyed by
  // the storage the repository keys its scope entries by.
  const fences = new ChatScopeFenceRegistry({
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    storageIdentity: chatScopeStorageIdentity,
    // CAN-9199 CQ-2c-0: a deletion clears the scope's daemon queue, as
    // Electron main's beginWorktreeDeletion clears its own, and its stored
    // queued rows, which the next snapshot would otherwise hydrate again.
    queueDeletion: (scope, storageIdentity): ChatScopeQueueDeletion => {
      // Every worktree id of the workspace whose storage is the fence's: a
      // send queued under the UUID is frozen by a fence begun under the
      // legacy storage key, and the other way round.
      const aliases = new Set([scope.worktreeId]);
      for (const worktreeId of queue.service.worktreeIdsWithEntries(
        scope.projectId,
      )) {
        let identity: string | undefined;
        try {
          identity = chatScopeStorageIdentity({
            projectId: scope.projectId,
            worktreeId,
          });
        } catch {
          identity = undefined;
        }
        if (identity === storageIdentity) aliases.add(worktreeId);
      }
      const deletions = [...aliases].map((worktreeId) =>
        queue.service.beginWorktreeDeletion(scope.projectId, worktreeId),
      );
      const deletion = {
        commit: (): void => {
          retries?.cancelMatching(
            (target) =>
              target.projectId === scope.projectId &&
              aliases.has(target.worktreeId),
            'scope-deleted',
          );
          deletions.forEach((each) => each.commit());
        },
        rollback: (): void => deletions.forEach((each) => each.rollback()),
      };
      return {
        // A stored discard that fails before its publication starts rolls the
        // in-memory deletion back and fails the settle definitely, so the
        // completion never answers `applied` while the next snapshot would
        // hydrate the rows back. Once a wipe began
        // removing the chats their stored rows go with them, and a read
        // could only fail (a draining scope) or readmit the deleted scope.
        // The stored discard reads and writes only the storage the fence
        // froze: a scope that resolves elsewhere now (its worktree row moved
        // meanwhile) is refused before that other storage is loaded, so it
        // fails closed.
        // A failure once the discard's publication started (a storage error
        // after its journal published, say) may still be applied by
        // recovery: the sends stay discarded in memory, never handed back to a scope whose
        // stored rows may be gone, and the settle reports it uncertain, never
        // as a definite failure.
        commit: async ({ chatsRemoved }): Promise<void> => {
          if (!chatsRemoved) {
            let written = false;
            try {
              // Pinned to the fenced storage from its listing through its
              // publication: every repository call resolves the scope to the
              // fenced storage or refuses before loading another, and the
              // live mapping is checked again as publication starts, so a
              // remap fails it before `written`, never after a write to (or
              // a lookup in) another storage.
              const pinned: PinnedChatScopeKey = {
                ...scope,
                storageDirectory: storageIdentity,
              };
              await discardStoredScopeQueue(
                repository,
                pinned,
                () => {
                  written = true;
                },
                () => assertSameStorage(scope, storageIdentity),
              );
              assertSameStorage(scope, storageIdentity);
            } catch (error) {
              if (!written) {
                deletion.rollback();
                throw error;
              }
              deletion.commit();
              throw new ChatScopeQueueDiscardUncertainError(error);
            }
          }
          deletion.commit();
        },
        rollback: (): void => deletion.rollback(),
      };
    },
  });
  const workers = seams.agentRuns(options, { frames });
  const runs: { current: CoreChatTurnRuns | null } = { current: null };
  const localWorker = createDaemonChatLocalWorker({
    operations,
    workers,
    sinkFor: (turnRunId) => runs.current?.sinkFor(turnRunId) ?? null,
  });
  let turns: CoreChatTurnRuns;
  let subagents: CoreSubagentRuns;
  try {
    turns = new CoreChatTurnRuns({
      operations,
      localWorker: localWorker.execution,
      onError,
    });
    // CAN-9199 S27a: a fenced scope starts no turn, and a fence's begin
    // refuses while one of the scope's turns is live, unless it asks for
    // the owner-side teardown (CAN-9908: a worktree removal), which
    // interrupts the scope's live turns through their own control.
    const beginTurn = turns.begin.bind(turns);
    const engine = turns;
    turns.begin = (request, runOptions): ReturnType<typeof beginTurn> =>
      fences.admitTurn(
        {
          projectId: request.params.scope.workspaceId,
          worktreeId: request.params.scope.worktreeId,
        },
        () => beginTurn(request, runOptions),
        (run) =>
          engine.control(
            run.ref.turnRunId,
            { kind: 'interrupt' },
            `chat-scope-teardown:${run.ref.turnRunId}`,
          ),
      );
    runs.current = turns;
    subagents = new CoreSubagentRuns({
      operations,
      localWorker: localWorker.execution,
      onError,
    });
  } catch (error) {
    events.close();
    unsubscribeChildSearch();
    queue.dispose();
    void search.close().catch(() => undefined);
    void localWorker.close().catch(() => undefined);
    throw error;
  }
  composedOn.add(operations);
  return {
    turns,
    subagents,
    localWorker,
    workers,
    frames,
    repository,
    fences,
    queue,
    search,
    events,
    unsubscribeChildSearch,
    releasePorts,
  };
}

/** The engines a started chat host runs; what its `core.chat.*` module begins turns on. */
export interface DaemonChatHostRuns {
  readonly turns: CoreChatTurnRuns;
  readonly subagents: CoreSubagentRuns;
  /** The sink the host handed the agent host for its turns' frames. */
  readonly frames: DaemonChatTurnFrameSink;
}

/** A daemon chat host, with the engines, repository, and search engine its start composed. */
export interface DaemonChatHost extends DaemonAgentHost {
  /** The started host's engines; undefined before start or when it refused. */
  runs(): DaemonChatHostRuns | undefined;
  /** The started host's chat repository; undefined before start, after stop, or when it refused. */
  repository(): ChatStateV2Repository | undefined;
  /** The started host's chat queue service; undefined before start, after stop, or when it refused. */
  queue(): ChatQueueService | undefined;
  /** The started host's chat search engine; undefined before start, after stop, or when it refused. */
  search(): DaemonChatSearchEngine | undefined;
  /**
   * CAN-9909 B1: a delegation transcript port for one scope over the live
   * repository; undefined before start, after stop, when it refused, or when
   * the ownership rows leave chat storage with Electron main. A port held
   * across a stop refuses each call typed. Consumed by B2's broker.
   */
  delegationTranscriptPort(
    scope: ChatScopeKey,
  ): DelegationTranscriptPort | undefined;
  /**
   * CAN-9908 L2-B3a: the root chats' delegation roots. A root delivers a
   * delegate's upward message through this host's queue (steered into the
   * running turn, else a hidden row) and withdraws its rows when closed.
   * Delivery throws before start and after stop. Dormant until B5b.
   */
  readonly delegationRoots: DelegationChatRoots;
}

/**
 * The daemon chat host (CAN-6995 C3/C6/C7, CAN-9199 S11b). Construction does
 * no I/O: the service's start checks mixed-build peer writer authority,
 * installs the daemon chat host ports, constructs `ChatStateV2Repository` over
 * the daemon's data root, and builds the turn and subagent engines and their
 * local worker. Its modules serve `core.chat.snapshot.get` and
 * `core.chat.list` over that repository. Its stop runs the quit order, drains
 * the repository, closes the local worker, and releases the chat host ports.
 */
export function composeDaemonChatHost(
  options: DaemonAgentHostOptions,
  seams: DaemonChatHostSeams = DAEMON_CHAT_HOST_SEAMS,
): DaemonChatHost {
  let host: ComposedChatHost | undefined;
  let refused: DaemonChatHostUnavailableReason | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let stopped = false;
  let failures = 0;
  let quit: AgentHostQuitResult | undefined;
  // This process's stopped-turn resume offers; none survive a restart.
  const resumes = new StoppedTurnResumeService();
  const onError = (error: unknown, context: string): void => {
    failures += 1;
    seams.onError?.(error, context);
  };
  // D3 wiring: only a host that composes its own turn attempts owns turns.
  const ownership =
    seams.turnAttempts || !seams.turnAttemptsFrom
      ? undefined
      : createDaemonChatTurnOwnership({
          getRepository: () => (stopped ? undefined : host?.repository),
        });
  const composedAttempts =
    seams.turnAttempts ??
    (ownership &&
      seams.turnAttemptsFrom?.({
        getRepository: () => (stopped ? undefined : host?.repository),
        ownership,
        getTurns: () => (stopped ? undefined : host?.turns),
        getLiveSessions: () => (stopped ? undefined : liveSessions),
        onError,
      }));
  // CAN-9199 L2-1': the live-turn bindings over the host's own attempts.
  const liveRepository = (): ChatStateV2Repository | undefined =>
    stopped ? undefined : host?.repository;
  const turnAttempts =
    composedAttempts &&
    withDaemonChatResumeOffers(composedAttempts, {
      getRepository: liveRepository,
      resumes,
      onError,
    });
  const queueExecution =
    turnAttempts &&
    createDaemonChatQueueExecution({
      attempts: turnAttempts,
      getRepository: liveRepository,
    });
  const launchResume =
    seams.launchResume ??
    (turnAttempts &&
      createDaemonChatTurnResumeLauncher({
        attempts: turnAttempts,
        getRepository: liveRepository,
      }));
  const interruptions =
    seams.interruptions === DAEMON_CHAT_REPOSITORY_INTERRUPTIONS
      ? createDaemonInterruptedChatRecorder({
          getRepository: () => (stopped ? undefined : host?.repository),
          ownership: options.ownership,
        })
      : seams.interruptions;
  // CAN-9908 L2-A2a: a queued row steers into the chat's running daemon turn.
  const queueSteer =
    turnAttempts &&
    createDaemonChatSteer({
      attempts: turnAttempts,
      getRepository: liveRepository,
      getTurns: () => (stopped ? undefined : host?.turns),
      onError,
    });
  const live = (): {
    service: ChatQueueService;
    repository: ChatStateV2Repository;
  } => {
    // A stopping host still withdraws rows until its queue is disposed; a
    // closed root admits nothing, so no delivery reaches it after stop.
    const current = host;
    if (!current) throw new Error('The daemon chat queue is not running.');
    return { service: current.queue.service, repository: current.repository };
  };
  const delegationRoots = new DelegationChatRoots({
    enqueue: async (request, delivery): Promise<'steered' | 'queued'> => {
      const { service, repository } = live();
      return enqueueHostMessage(service, repository, request, {
        ...delivery,
        ...(queueSteer && { steerQueued: queueSteer }),
      });
    },
    cancel: async (target, ids): Promise<void> => {
      const { service, repository } = live();
      return cancelHostMessages(service, repository, target, ids);
    },
    holds: (target, id): boolean =>
      !stopped && host?.queue.service.holdsUserMessage(target, id) === true,
  });
  let rootsClosing: Promise<void> | undefined;
  const closeRoots = (): Promise<void> =>
    delegationRoots
      .close()
      .catch((error: unknown) => onError(error, 'chat-host:delegation-roots'));
  const readsModule = createDaemonChatReadsModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    beginEventsSnapshot: (scope) =>
      stopped ? undefined : host?.events.beginSnapshot(scope),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    // CAN-9199 CQ-2a: a scope's first snapshot read answers its leftover
    // remote admissions.
    admit: (module) =>
      withScopeLoadAdmissionRejection(module, {
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        getFences: () => getFences(),
        onError,
        // CAN-9908: a retry state an earlier daemon run left is dropped.
        clearStaleRetries: (repository, scope) =>
          retries?.clearStale(repository, scope) ?? Promise.resolve(),
      }),
  });
  const contentReadsModule = createDaemonChatContentReadsModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
  });
  const eventsModule = createDaemonChatEventsModule({
    getEvents: () => (stopped ? undefined : host?.events),
  });
  const searchModule = createDaemonChatSearchModule({
    dataRoot: options.canonicalDataRoot,
    getSearch: () => (stopped ? undefined : host?.search),
  });
  const getFences = (): ChatScopeFenceRegistry | undefined =>
    stopped ? undefined : host?.fences;
  // Shared across chat write modules so reusing a commandId across lifecycle
  // and queue instructions conflicts instead of replaying another op's receipt.
  const commandFingerprints = createDaemonChatCommandFingerprints();
  // CAN-9199 S27a: every chat write module is admitted through the scope
  // deletion fences, outside its command keys (review run 5, Important).
  const admitScope = (module: RuntimeModule): RuntimeModule =>
    wrapChatModuleWithScopeAdmission(module, getFences, {
      ownership: options.ownership,
    });
  // CAN-9199 CQ-2a: live session and turn writes, admitted through the same
  // fences. Their schemas carry no scope code, so a fenced scope refuses them
  // with the fence's text and no code.
  const admitLiveScope = (module: RuntimeModule): RuntimeModule => {
    const admitted = admitScope(module);
    const instructions = Object.fromEntries(
      Object.entries(admitted.handlers.instructions).map(([name, handler]) => [
        name,
        async (
          params: unknown,
          context: CanopyHandlerContext,
        ): Promise<unknown> => {
          try {
            return await handler(params, context);
          } catch (error) {
            if (
              error instanceof CanopyOperationError &&
              error.payload.code === 'core.chat.scope.deleting'
            )
              throw new CanopyOperationError(
                {
                  kind: 'failed_precondition',
                  message: error.payload.message,
                  retry: { kind: 'never' },
                },
                error,
              );
            throw error;
          }
        },
      ]),
    );
    return { ...admitted, handlers: { ...admitted.handlers, instructions } };
  };
  // CAN-9909 8-C D5c-L: live sessions over the turn attempt store, only
  // where turn attempts compose; default seams compose neither.
  const liveSessions: DaemonChatLiveSessions | undefined =
    seams.liveSessions ??
    (turnAttempts &&
      createDaemonChatLiveSessions({
        attempts: turnAttempts,
        worker: () => (stopped ? undefined : host?.workers.turns),
        ...(seams.approvalRevision && {
          approvalRevision: seams.approvalRevision,
        }),
        ...(seams.suspendDelegation && {
          suspendDelegation: seams.suspendDelegation,
        }),
        ...(seams.liveApprovalMode && {
          liveApprovalMode: seams.liveApprovalMode,
        }),
        getRepository: () => (stopped ? undefined : host?.repository),
      }));
  // CAN-9908: the messaging module's daemon-internal send, bound once the
  // module below composes; the retries send through it.
  let internalSend: DaemonChatInternalSend | undefined;
  // CAN-9908: the daemon's own transient-error retries of its turns, only
  // where turn attempts compose (behind every agent namespace row).
  const retries: DaemonChatTransientRetryHost | undefined =
    seams.transientRetry || !turnAttempts
      ? undefined
      : createDaemonChatTransientRetries({
          getRepository: liveRepository,
          getQueue: () => (stopped ? undefined : host?.queue.service),
          attempts: turnAttempts,
          sendInternal: (request) => {
            if (!internalSend)
              throw new Error(
                'The daemon chat messaging module is not composed.',
              );
            return internalSend(request);
          },
          autoRetry: () =>
            seams.autoRetryTransientErrors?.() ?? Promise.resolve(false),
          admit: (scope, run) => admitFoundScope(scope, run),
          onError,
          ...seams.transientRetryTiming,
        });
  const unsubscribeRetrySignals = retries && seams.retrySignals?.(retries);
  const transientRetry = seams.transientRetry ?? retries;
  // CAN-9199 S20: chat create and update writes, gated by the same rows.
  // CAN-9199 S27a: admitted through the scope deletion fences.
  const lifecycleModule = createDaemonChatLifecycleModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    // CAN-9199 S23: archive and delete, with the host's archive ports.
    ...(seams.archive && { archive: seams.archive }),
    onError,
    commandFingerprints,
    ...(liveSessions && { liveSessions }),
    ...(seams.modelChangeHooks && { modelChangeHooks: seams.modelChangeHooks }),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    admit: admitScope,
  });
  // CAN-9199 B2-B: live session reads and controls, and transient retries.
  // CAN-9199 CQ-2a: admitted through the scope deletion fences, as lifecycle is.
  const sessionModule = createDaemonChatSessionModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getQueue: () => (stopped ? undefined : host?.queue.service),
    ...(liveSessions && { liveSessions }),
    ...(transientRetry && { transientRetry }),
    // CAN-9199 B3-E: core.chat.resetToPoint reads and commits here.
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.resetCheckouts && { resetCheckouts: seams.resetCheckouts }),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    admit: admitLiveScope,
  });
  // CAN-9199 L2-2: Bot decision Overrides commit here, admitted like the
  // session writes.
  const botDecisionModule = createDaemonChatBotDecisionModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitLiveScope,
  });
  // CAN-6995 / CAN-9909 Z-ING-a2: Electron main's host turn pauses, admitted
  // through the scope deletion fences, which refuse them with
  // core.chat.scope.deleting while one holds the scope.
  const ingestModule = createDaemonChatIngestModule({
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitScope,
  });
  // CAN-6995 (push 12 item 4c): Claude Code terminal transcript imports, read
  // and merged here for the desktop peer, admitted through the scope deletion
  // fences like every other chat write, so a service fence drains and
  // excludes them.
  const terminalTranscriptModule = createDaemonChatTerminalTranscriptModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    ...(seams.fileRoots && { fileRoots: seams.fileRoots }),
    admit: admitScope,
  });
  // CAN-9905: Claude Code terminal launch read/seed and
  // settlement commit here, admitted like the session and Bot decision writes.
  const claudeTerminalLaunchModule = createDaemonChatClaudeTerminalLaunchModule(
    {
      dataRoot: options.canonicalDataRoot,
      ownership: options.ownership,
      getRepository: () => (stopped ? undefined : host?.repository),
      ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
      admit: admitLiveScope,
    },
  );
  // CAN-9199 S27a: scope flush and the deletion fence.
  const scopeModule = createDaemonChatScopeModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    getFences,
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    // CAN-6995: the workflow Library archive's per-call repository over the
    // workflow chat root, composed here with the host's own.
    createWorkflowArchiveRepository: ({ ownershipRows, resolvePaths }) =>
      new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows,
        enableFormat4: true,
        format4Promotion: (): boolean => false,
        resolvePaths,
      }),
  });
  // CAN-9199 S29a: chat queue cancel and update (edit/move/lock/steer), gated by the same rows.
  // CAN-9199 S27a: admitted through the scope deletion fences, as lifecycle is.
  const queueModule = createDaemonChatQueueModule({
    ...(queueExecution &&
      ownership && {
        liveExecution: {
          ownershipKnown: (target): Promise<boolean> => ownership.known(target),
        },
      }),
    getRepository: () => (stopped ? undefined : host?.repository),
    getQueue: () => (stopped ? undefined : host?.queue.service),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    commandFingerprints,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    admit: admitScope,
    admitHydration: async (scope, hydrate): Promise<boolean> => {
      const fences = getFences();
      if (!fences) {
        await hydrate();
        return true;
      }
      if (fences.isFenced(scope)) return false;
      let ran = false;
      try {
        await fences.runAdmitted(scope, () => {
          ran = true;
          return hydrate();
        });
      } catch (error) {
        // Refused before it ran: a fence held the scope by then.
        if (!ran) return false;
        throw error;
      }
      return true;
    },
  });
  // CAN-9199 S31a: chat message send (terminal prompt commit and standard admission).
  // CAN-9199 S27a: admitted through the scope deletion fences, as lifecycle is.
  const messagingModule = createDaemonChatMessagingModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    getTurns: () => (stopped ? undefined : host?.turns),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    commandFingerprints,
    admit: admitScope,
    ...(turnAttempts && { turnAttempts }),
    ...(seams.liveShareQuotes && { liveShareQuotes: seams.liveShareQuotes }),
    // CAN-9909 D3 (AQ-6): a send queued behind a running turn joins the queue.
    admitQueued: (_scope, row) => {
      if (!stopped)
        host?.queue.service.hydratePersistedInput(
          row.request,
          row.id,
          row.origin,
          row.enqueuedAtMs,
        );
    },
    admittedUserMessageIds: (target) =>
      stopped ? undefined : host?.queue.service.admittedUserMessageIds(target),
    // CAN-9908: a person's send holds the chat's retry while it is admitted
    // and ends it once accepted.
    ...(retries && {
      holdUserSends: (module: RuntimeModule): RuntimeModule =>
        withDaemonRetryUserSends(module, retries),
    }),
    bindInternalSend: (send) => {
      internalSend = send;
    },
  });
  // CAN-9909 8-C S31b: the turn launch, the only path that starts a daemon
  // chat turn; refuses execution_uncomposed until D5a composes attempts.
  const turnLaunchModule = createDaemonChatTurnLaunchModule({
    ...(turnAttempts && { attempts: turnAttempts }),
    ownership: options.ownership,
    admit: admitScope,
  });
  // CAN-9199 CQ-2a: a live write whose params name no scope (a question
  // answer, a turn cancel) is admitted under the scope its lookup found.
  const admitFoundScope = <T>(
    scope: { projectId: string; worktreeId: string },
    run: () => Promise<T>,
  ): Promise<T> => {
    const fences = getFences();
    if (!fences) return run();
    if (fences.isFenced(scope)) throw chatScopeDeletingError();
    return fences.runAdmitted(scope, run);
  };
  // CAN-9199 S32a: an idle or archived chat's turn cancel, gated by the same rows.
  // CAN-9199 CQ-2a: live-turn and turn-cancel writes are admitted through the
  // scope deletion fences; a question answer, whose params name no scope,
  // through its looked-up scope.
  // CAN-9908 L2-Q1: question waits over the host's own turn runs (S2a).
  const questionWaitsAdapter: DaemonChatQuestionWaitsAdapter | undefined =
    seams.questionWaits || !turnAttempts
      ? undefined
      : createDaemonChatQuestionWaits({
          getRepository: liveRepository,
          getTurns: () => (stopped ? undefined : host?.turns),
          admit: admitFoundScope,
          onError,
        });
  const questionWaits = seams.questionWaits ?? questionWaitsAdapter;
  let unobserveWaits: (() => void) | undefined;
  const liveTurnModule = createDaemonChatLiveTurnModule({
    getRepository: () => (stopped ? undefined : host?.repository),
    getSearch: () => (stopped ? undefined : host?.search),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    resumes,
    ...(questionWaits && { questionWaits }),
    ...(launchResume && { launchResume }),
    admitScope: admitFoundScope,
    admit: admitLiveScope,
  });
  const turnCancelModule = createDaemonChatTurnCancelModule({
    retries,
    getRepository: () => (stopped ? undefined : host?.repository),
    getSearch: () => (stopped ? undefined : host?.search),
    getTurns: () => (stopped ? undefined : host?.turns),
    dataRoot: options.canonicalDataRoot,
    ownership: options.ownership,
    ...(seams.repositoryOptions?.now && { now: seams.repositoryOptions.now }),
    onError,
    admitScope: admitFoundScope,
    admit: admitLiveScope,
    launchedScopes: (chatId, turnId) =>
      stopped
        ? []
        : [
            ...(ownership?.runningScopes(chatId, turnId) ?? []),
            ...(turnAttempts?.launchingScopes(chatId, turnId) ?? []),
          ],
    ...(turnAttempts && { turnAttempts }),
  });
  const health = (): RuntimeHealthCheck => {
    if (refused) {
      return {
        name: DAEMON_AGENT_HOST_SERVICE,
        status: 'warn',
        message: MESSAGES[refused],
        reason: refused,
        details: {
          served: [],
          failures,
        },
      };
    }
    if (stopped || !host) {
      return {
        name: DAEMON_AGENT_HOST_SERVICE,
        status: 'warn',
        message: MESSAGES.chat_state_not_composed,
        reason: 'chat_state_not_composed',
        details: {
          served: [],
          failures,
          ...(quit && { quitRecord: quit.record }),
        },
      };
    }
    return {
      name: DAEMON_AGENT_HOST_SERVICE,
      status: 'pass',
      message:
        'The chat host is composed and serving chat snapshot reads, chat search, and turn operations.',
      details: {
        served: [...DAEMON_CHAT_HOST_SERVED],
        failures,
        // Every frame is answered `not_ingested` until turn-frame ingestion composes.
        frames: { ...host.frames.counts() },
        // D5a: closed-bucket counts of this process's launch attempts.
        ...(turnAttempts && { turnAttempts: turnAttempts.counts() }),
        ...(quit && { quitRecord: quit.record }),
      },
    };
  };
  return {
    modules: [
      createBotChatReadsModule(
        options.canonicalDataRoot,
        options.ownership,
        () => !stopped && host !== undefined,
      ),
      readsModule,
      contentReadsModule,
      searchModule,
      lifecycleModule,
      scopeModule,
      turnCancelModule,
      liveTurnModule,
      sessionModule,
      botDecisionModule,
      createMcpRefRewriteModule({
        dataRoot: options.canonicalDataRoot,
        ownership: options.ownership,
        getRepository: () => (stopped ? undefined : host?.repository),
        admit: admitLiveScope,
      }),
      ingestModule,
      terminalTranscriptModule,
      claudeTerminalLaunchModule,
      eventsModule,
      queueModule,
      messagingModule,
      turnLaunchModule,
    ],
    runs: () =>
      host && {
        turns: host.turns,
        subagents: host.subagents,
        frames: host.frames,
      },
    repository: () => (stopped ? undefined : host?.repository),
    expireAppAdvisorArchives: async (worktreeId, beforeMs, checkActive) => {
      if (stopped || !host) throw new Error('The chat host is not running.');
      await expireAdvisorScope(
        options.canonicalDataRoot,
        options.ownership,
        host.fences,
        host.repository,
        worktreeId,
        beforeMs,
        checkActive,
      );
    },
    queue: () => (stopped ? undefined : host?.queue.service),
    search: () => (stopped ? undefined : host?.search),
    delegationRoots,
    delegationTranscriptPort: (scope) =>
      createDaemonDelegationTranscriptPort(
        { getRepository: liveRepository, ownership: options.ownership },
        scope,
      ),
    clientLeaseEnded: (leaseId) => {
      getFences()?.leaseEnded(leaseId);
    },
    runWithScopeRollback: (scope, operation) => {
      if (stopped || !host)
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: 'The daemon chat host is not running.',
          retry: { kind: 'same_request' },
        });
      const current = host;
      return current.fences.runExclusiveRollback(
        current.repository,
        scope,
        (pinned) => operation(current.repository, pinned),
      );
    },
    service: {
      name: DAEMON_AGENT_HOST_SERVICE,
      plane: 'core',
      dependsOn: [DAEMON_OPERATION_LEDGER_SERVICE],
      // Optional: a host that cannot compose degrades the daemon instead of
      // refusing its startup, as an unavailable host does.
      required: false,
      start: async (): Promise<void> => {
        if (stopped || host || refused) return;
        if (starting) {
          await starting;
          return;
        }
        const runStart = async (): Promise<void> => {
          const authority = seams.checkWriterAuthority
            ? await seams.checkWriterAuthority()
            : await checkDaemonChatWriterAuthority({
                dataRoot: options.canonicalDataRoot,
                inspect:
                  options.inspectProcess ??
                  ((): Promise<PlatformProcessInspection> =>
                    Promise.resolve({
                      state: 'unverifiable',
                      reason: 'no_process_inspector',
                    })),
              });
          if (stopped) return;
          if (authority.kind === 'refused') {
            refused = authority.reason;
            return;
          }
          let releasePorts: () => void;
          try {
            releasePorts = installDaemonChatHostPorts({
              dataRoot: options.canonicalDataRoot,
              ...(options.toolsNamespace !== undefined && {
                toolsNamespace: options.toolsNamespace,
              }),
            });
          } catch (error) {
            if (error instanceof DaemonChatPortsInUseError) {
              refused = 'chat_ports_in_use';
              return;
            }
            throw error;
          }
          let composed: ComposedChatHost;
          try {
            composed = compose(
              options,
              seams,
              onError,
              releasePorts,
              ownership,
              queueExecution,
              queueSteer,
              (target, deliveryId) =>
                delegationRoots.isDeliveryActive(target, deliveryId),
              retries,
            );
          } catch (error) {
            releasePorts();
            throw error;
          }
          // Settle what a cut-off turn left running before anything is served.
          if (seams.reconciliation === 'on_start')
            await reconcileDaemonChatHostOnStart({
              repository: composed.repository,
              operations: options.operations,
              ownership: options.ownership,
              now: seams.repositoryOptions?.now ?? Date.now,
              onError,
            }).catch((error: unknown) => {
              onError(error, 'chat host start reconciliation');
            });
          // CAN-9908 fix round 2 (C): a scope wipe a previous host recorded
          // and did not finish closes its storage before any chat write is
          // admitted, and stays closed until its replay, started as the host
          // serves, settles it; a new chat in it would be wiped with it.
          await scopeModule.closeRecordedDeletions(composed.fences);
          host = composed;
          void scopeModule.replayDeletionRecords(
            composed.repository,
            composed.fences,
          );
          if (questionWaitsAdapter)
            unobserveWaits = composed.turns.observeWaits(
              questionWaitsAdapter.observer,
            );
          // L2-1': with live execution composed, queued rows drain now.
          if (queueExecution) composed.queue.service.releaseStartupDrainHold();
          // A stop that ran during the reconciliation found no host to tear
          // down; tear this one down now, as that stop would have.
          if (stopped) await stopComposed();
        };
        starting = runStart();
        try {
          await starting;
        } finally {
          starting = undefined;
        }
      },
      health,
      stop: {
        // Cancel-work: the ledger is still open (it closes in phase 7).
        3: async (): Promise<void> => {
          // Before any broker cleanup: no root admits a steer or row after.
          rootsClosing ??= closeRoots();
          if (!host || quit) return;
          const { workers } = host;
          quit = await quitAgentHost({
            runs: host.turns,
            operations: options.operations,
            recorder: interruptions,
            abandon: (ref) => workers.abandon(ref),
            requestedBy: QUIT_REQUESTED_BY,
            onError,
          });
          // A wait whose run settles after the repository stops keeps no row.
          await questionWaitsAdapter?.close();
        },
        5: async (): Promise<void> => {
          // No live owner survives a stop: phase 3 froze every root, and
          // stopComposed retries a failed withdrawal once fences end.
          await rootsClosing;
          stopped = true;
          ownership?.dispose();
          // CAN-9908: no retry outlives the host (CAN-6995 Q4).
          unsubscribeRetrySignals?.();
          retries?.dispose();
          return stopComposed();
        },
      },
    },
  };
  function stopComposed(): Promise<void> {
    if (stopping) return stopping;
    const current = host;
    if (!current) return Promise.resolve();
    stopping = (async (): Promise<void> => {
      unobserveWaits?.();
      unobserveWaits = undefined;
      current.events.close();
      try {
        current.unsubscribeChildSearch();
        // End every fence first: a storage fence holds the repository.
        await current.fences.dispose();
        // CAN-9908 L2-B3a: a root withdrawal a fence refused is retried now.
        await closeRoots();
        current.queue.dispose();
        await current.repository.drainAll();
      } catch (error) {
        onError(error, 'chat-host:drain-repository');
      } finally {
        try {
          await current.search.close();
        } catch (error) {
          onError(error, 'chat-host:close-search');
        }
        try {
          await current.localWorker.close();
        } finally {
          composedOn.delete(options.operations);
          current.releasePorts();
        }
      }
    })();
    return stopping;
  }
}

export type CreateDaemonChatHostFactory = (
  seams?: DaemonChatHostSeams,
) => CreateDaemonAgentHost;

/** The daemon's agent host factory over the chat host. */
export const createDaemonChatHostFactory: CreateDaemonChatHostFactory =
  (seams = DAEMON_CHAT_HOST_SEAMS) =>
  (options) =>
    composeDaemonChatHost(options, seams);
