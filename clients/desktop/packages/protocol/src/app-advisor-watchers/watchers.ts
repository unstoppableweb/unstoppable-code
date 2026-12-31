// App Advisor watcher record types: the persisted watcher row, its target,
// destination, backend-only runtime state and the renderer summary. Moved
// unchanged from @canopy/desktop-shared/types, @canopy/execution-engine and
// @canopy/agent-actions, which re-export them (CAN-9910).
import type { AgentProviderType } from '../agent-providers';
import type { StoredBotModeOrigins } from '../bots/bot-mode-origins';
import type { ChatModel } from '../chat-models';
import type {
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowJobConclusion,
  GitHubWorkflowJobSnapshot,
  GitHubWorkflowRunConclusion,
  GitHubWorkflowRunIntermediateStatus,
  GitHubWorkflowRunSnapshot,
} from '../github-workflows';
import type { HookScope, HookTriggerName } from '../hook-triggers';
import type { ChatWatcherAvailability } from './chat-watchers';
import type {
  GitHubPullRequestNotificationSelection,
  GitHubPullRequestSnapshot,
  GitHubPullRequestTarget,
  GitHubPullRequestWatchProgress,
  GitHubPullRequestWatcherEvent,
  GitHubWatchItem,
  GitHubWorkflowRunTransition,
  GitHubWorkflowRunWatchProgress,
  GitHubWorkflowWatcherEvent,
} from './github';
import type {
  LocalWatcherRuntimeState,
  LocalWatcherTarget,
} from './local-watchers';
import type {
  PrMergeQueueCursor,
  PrMergeQueuePendingExit,
} from './merge-queue';

/**
 * Discriminator for the kind of event a watcher waits for. New variants must
 * extend both this union and the host's watcher target union so the catalog,
 * scheduler, and event-matching layers stay in lockstep.
 *
 * - `project_task_chat_completion` / `bot_task_chat_completion` — a canonical
 *   project or bot chat input reaches its terminal event.
 * - `project_new_chat_started` / `bot_new_chat_started` — a newly tracked chat
 *   in a canonical project or bot scope receives its first input.
 * - `worktree_chat_completion` — a worktree-scoped chat turn reaches an idle
 *   terminal state.
 * - `standalone_chat_completion` — a standalone chat turn reaches an idle
 *   terminal state.
 * - `worktree_new_chat_started` — a new tracked chat in a worktree receives
 *   its first user message.
 * - `standalone_new_chat_started` — a new tracked chat in a standalone chat
 *   project receives its first user message.
 * - `worktree_pipeline_completion` — a pipeline execution attached to a
 *   worktree pauses or reaches one of the configured terminal statuses.
 * - `worktree_hook_triggered` — a worktree hook trigger fires automatically,
 *   whether or not a hook action is configured or paused.
 * - `automation_run` — an automation (scheduled activity) run reaches its
 *   outcome. Failed and skipped runs fire immediately; successful runs fire
 *   when the dispatched work (chat turn or pipeline execution) completes, so
 *   the subscriber is never stranded waiting on a run that ended early.
 * - `github_workflow_runs_changed` — one or more of the grouped GitHub Actions
 *   workflow runs a `github_workflow_runs` watcher tracks transitions into a
 *   state selected for notification.
 * - `github_pull_requests_changed` — a pull request a `github_pull_requests`
 *   watcher tracks merged or closed without merging.
 */
export type AgentWatcherTriggerType =
  | 'project_task_chat_completion'
  | 'project_new_chat_started'
  | 'bot_task_chat_completion'
  | 'bot_new_chat_started'
  | 'worktree_chat_completion'
  | 'standalone_chat_completion'
  | 'worktree_new_chat_started'
  | 'standalone_new_chat_started'
  | 'worktree_pipeline_completion'
  | 'worktree_hook_triggered'
  | 'automation_run'
  | 'github_workflow_runs_changed'
  | 'github_pull_requests_changed'
  | 'scheduled_wakeup'
  | 'command_watch_resolved';

/** The kind of event an App Advisor watcher waits for; see `AgentWatcherTriggerType`. */
export type AppAdvisorWatcherTriggerType = AgentWatcherTriggerType;

/**
 * Lifecycle status of an App Advisor watcher, as observed by the main-process
 * scheduler. Renderer surfaces only display `active` and `delivery_failed`
 * rows; `firing` is a transient internal state captured while the scheduler
 * is mid-flight, and `fired` watchers remain persisted for diagnostics but
 * never appear in renderer snapshots.
 */
export type AppAdvisorWatcherStatus =
  | 'active'
  | 'firing'
  | 'fired'
  | 'delivery_failed';

/**
 * Terminal statuses a `worktree_pipeline_completion` watcher will treat as a
 * consuming fire trigger. Paused executions also notify watchers, but pause is
 * non-consuming and intentionally not part of this filter.
 */
export type AppAdvisorPipelineTerminalStatus =
  | 'success'
  | 'failure'
  | 'cancelled';

/**
 * Closed union describing the resource an App Advisor watcher monitors. The
 * `kind` discriminator selects which other fields are required. Backend
 * code constructs watchers from {@link SetupAppAdvisorWatchersInput} payloads;
 * renderer code receives them embedded in {@link AppAdvisorWatcherSummary}.
 *
 * Notes on each variant:
 *  - `worktree_chat`: required `projectId`/`worktreeId`/`chatId` reference a
 *    worktree-scoped chat tab. Optional display fields are server-captured so
 *    renderer surfaces can avoid showing raw ids. Optional `turnUserMessageId`
 *    binds the watcher to the turn of that user message: a completion stamped
 *    with another turn's id does not fire it.
 *  - `standalone_chat`: required `projectId`/`chatId` reference a standalone
 *    chat under a standalone chat project. Optional display fields are
 *    server-captured so renderer surfaces can avoid showing raw ids. Optional
 *    `turnUserMessageId` binds it the same way.
 *  - `worktree_chat_scope`: required `projectId`/`worktreeId` reference a
 *    worktree whose future newly-started chats should be watched.
 *  - `standalone_chat_project`: required `projectId` references a standalone
 *    chat project whose future newly-started chats should be watched.
 *  - `worktree_pipeline`: pipeline-execution scope is optional — callers may
 *    pin a specific `executionId` (one-shot), narrow by `pipelineId`/`pipelineName`,
 *    or constrain the firing terminal status set via `terminalStatuses`.
 *    When `terminalStatuses` is omitted, backend matching defaults to firing
 *    on any terminal status. Pipeline pause notifications are also delivered
 *    and leave the watcher active. Optional display fields are server-captured
 *    so renderer surfaces can avoid showing raw ids.
 *  - `worktree_hook`: required `projectId`/`worktreeId` plus `triggerName`
 *    watch a worktree hook trigger. Optional `hookKey` or `scope`/`repoId`
 *    narrow matching to one configured hook entry. When omitted, any hook
 *    scope for that trigger in the worktree matches.
 *  - `automation`: required `automationId` references a scheduled activity.
 *    Automations are global to the user, so the target carries no
 *    project/worktree scope. `automationName` is server-captured for display.
 */
export type AppAdvisorWatcherTarget =
  | LocalWatcherTarget
  | {
      kind: 'worktree_chat';
      projectId: string;
      worktreeId: string;
      chatId: string;
      turnUserMessageId?: string;
      workspaceName?: string;
      worktreeBranchName?: string;
      chatTitle?: string;
      chatDescription?: string;
      providerType?: AgentProviderType;
      model?: ChatModel;
    }
  | {
      kind: 'standalone_chat';
      projectId: string;
      chatId: string;
      turnUserMessageId?: string;
      projectName?: string;
      chatTitle?: string;
      chatDescription?: string;
      providerType?: AgentProviderType;
      model?: ChatModel;
    }
  | {
      kind: 'worktree_chat_scope';
      projectId: string;
      worktreeId: string;
      workspaceName?: string;
      worktreeBranchName?: string;
    }
  | {
      kind: 'standalone_chat_project';
      projectId: string;
      projectName?: string;
    }
  | {
      kind: 'worktree_pipeline';
      projectId: string;
      worktreeId: string;
      executionId?: string;
      pipelineId?: string;
      /**
       * Cloud runs (CAN-6391): the cloud run `executionId` names, or the
       * cloud runs of the project's owner that start after the watcher is
       * armed. Omitted: runs on this computer, in this worktree.
       */
      runOn?: 'cloud';
      workspaceName?: string;
      worktreeBranchName?: string;
      pipelineName?: string;
      pipelineDescription?: string;
      executionStatus?: string;
      executionStartedAt?: string;
      terminalStatuses?: AppAdvisorPipelineTerminalStatus[];
    }
  | {
      kind: 'worktree_hook';
      projectId: string;
      worktreeId: string;
      triggerName: HookTriggerName;
      hookKey?: string;
      scope?: HookScope;
      repoId?: string;
      repoName?: string;
      workspaceName?: string;
      worktreeBranchName?: string;
      hookLabel?: string;
    }
  | {
      kind: 'automation';
      automationId: string;
      automationName?: string;
    }
  | {
      /**
       * A grouped GitHub Actions workflow-run watcher. Created exclusively via
       * the `WatchGitHubItems` tool (never `setup_watchers`). `notifyOn` is the
       * normalized filter (the `"any"` alias has been expanded to the complete
       * enum) and applies to every item.
       *
       * Contract constraints (enforced by the backend on write, relied on by
       * the frontend on read): `display.sample` persists at most five entries;
       * `display.repositories` is unique, sorted, and capped to the
       * repositories represented by the 20-item limit.
       */
      kind: 'github_workflow_runs';
      items: GitHubWatchItem[];
      notifyOn: {
        statuses: GitHubWorkflowRunIntermediateStatus[];
        conclusions: GitHubWorkflowRunConclusion[];
        jobConclusions: GitHubWorkflowJobConclusion[];
      };
      display: {
        repositories: string[];
        sample: Array<{
          repository: string;
          runId: string;
          runAttempt: number;
          workflowName?: string;
          runNumber?: number;
        }>;
      };
    }
  | {
      /**
       * A grouped pull request watcher created via `WatchGitHubItems`. Every
       * item notifies on merge, close without merging, and removal from the
       * merge queue; `notifyOn` adds queue entry and phase changes and is
       * written only when it differs from that default. Same `display`
       * bounds as `github_workflow_runs`.
       */
      kind: 'github_pull_requests';
      items: GitHubPullRequestTarget[];
      notifyOn?: GitHubPullRequestNotificationSelection;
      display: {
        repositories: string[];
        sample: Array<{
          repository: string;
          number: number;
          title?: string;
        }>;
      };
    };

/**
 * Destination chat the watcher posts its follow-up message to when it fires.
 *
 * `projectId` and `worktreeId` identify the chat that receives the fired
 * message. App Advisor tools always use the App Advisor sentinel destination;
 * worktree-scoped Canopy tools use the current worktree chat as destination.
 * Provider tools must never accept destination fields from the model — the
 * backend captures them from the active chat runtime.
 *
 * `delegationId` is set only for watchers a managed delegate created through
 * its app tools. The triple still names the delegate's root chat, which keeps
 * worktree scoping, cleanup, and the user's watcher list on that chat, but the
 * fired message is delivered to the delegate as a host message, never to the
 * chat. Only that delegate's watcher tools can list or delete such a watcher.
 */
export interface AppAdvisorWatcherDestination {
  projectId: string;
  worktreeId: string;
  chatId: string;
  chatTitle?: string;
  delegationId?: string;
  /**
   * Display-only name and depth of the `delegationId` delegate, captured when
   * it created the watcher. Never part of the recipient identity.
   */
  delegationDescription?: string;
  delegationDepth?: number;
}

/**
 * The managed delegate that created a watcher and receives its notifications.
 * `description` and `depth` are absent for watchers created before they were
 * recorded.
 */
export interface AppAdvisorWatcherOwnerDelegate {
  delegationId: string;
  description?: string;
  /** Direct children of the chat are depth 1. */
  depth?: number;
}

/**
 * Backend-only durable runtime state for an `automation_run` watcher. Records
 * the dispatched work of a successful automation run so the watcher can fire
 * on that work's completion. Persisting the correlation in the watchers file
 * lets it survive an app restart; on restart the service resolves stale
 * correlations by firing the watcher with an explicit notice instead of
 * silently stranding it.
 */
export type AppAdvisorAutomationRunRuntimeState = {
  kind: 'automation_run';
  pendingCorrelation: {
    runId: string;
    activityName: string;
    manual: boolean;
    recordedAt: string;
    /** Dispatched chat to correlate with a future chat terminal event. */
    chat?: {
      scope: 'worktree' | 'standalone';
      projectId: string;
      worktreeId?: string;
      chatId: string;
      /**
       * When set, only a terminal event whose payload carries this
       * `canopy_turn_user_message_id` matches — a run_now dispatch can queue
       * behind an already-active turn whose completion must not consume the
       * watcher. Events without the payload field fall back to chat-identity
       * matching so providers that do not stamp turn ids cannot strand it.
       */
      turnUserMessageId?: string;
    };
    /** Dispatched pipeline execution to correlate with its terminal event. */
    pipelineExecutionId?: string;
  };
};

/**
 * Backend-only durable runtime state for a `github_workflow_runs` watcher.
 *
 * **Contract rule (must-not-cross-the-boundary):** this type is declared here
 * but only the main process reads/writes it. It must **not** appear in
 * {@link AppAdvisorWatcherSummary}, renderer IPC, {@link SearchAppAdvisorWatchersResult},
 * {@link SetupAppAdvisorWatchersInput}, or any `WatchGitHubItems` response. The
 * observation/scheduling/delivery behavior that populates it lives in the
 * backend plan. The only renderer-visible derivative is the bounded
 * {@link AppAdvisorWatcherSummary.githubProgress} projection (last run
 * snapshot plus job cursors per item), which the same way `localProgress`
 * does for local watchers — never the queued events, outbox, or retry state.
 */
export type AppAdvisorGitHubWatcherRuntimeState = {
  kind: 'github_workflow_runs';
  items: Array<{
    key: string;
    runAttempt: number;
    last: GitHubWorkflowRunSnapshot;
    /**
     * Bounded job cursors for the pinned attempt. Read for every watcher so
     * the chat card can show per-job progress; absent only on rows persisted
     * before job observation became unconditional.
     */
    jobs?: GitHubWorkflowJobSnapshot[];
    /**
     * The run's declared job graph, read once from the workflow files pinned
     * by `last.definitionSource`. Best-effort: absent until a read succeeds.
     */
    definition?: GitHubWorkflowDefinitionGraph;
    settledAt?: string;
  }>;
  queuedEvents?: GitHubWorkflowWatcherEvent[];
  /** Retire after the final queued event batch is acknowledged. */
  consumeAfterQueuedDeliveries?: boolean;
  /**
   * When the desktop GitHub broker said it will read this watcher's runs
   * again after a rate limit or quota reserve held them back. Cleared by the
   * next successful read.
   */
  rateLimitedUntil?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
  } & (
    | {
        events: GitHubWorkflowWatcherEvent[];
        transitions?: never;
      }
    | {
        /** Legacy pre-job-event outbox shape, normalized on read. */
        transitions: GitHubWorkflowRunTransition[];
        events?: never;
      }
  );
};

/**
 * Backend-only durable runtime state for a `github_pull_requests` watcher.
 * Same boundary rule as {@link AppAdvisorGitHubWatcherRuntimeState}. Items
 * settle independently; the watcher is consumed only after every item's
 * terminal event has been delivered.
 */
export type AppAdvisorGitHubPullRequestWatcherRuntimeState = {
  kind: 'github_pull_requests';
  items: Array<{
    /** `owner/repository#number`. */
    key: string;
    last: GitHubPullRequestSnapshot;
    settledAt?: string;
    settledAs?: 'merged' | 'closed';
    /** Merge queue timeline position already interpreted. */
    queueCursor?: PrMergeQueueCursor;
    /** A queue exit held for one more sample before it is reported. */
    queuePendingExit?: PrMergeQueuePendingExit;
    /** Set once an unrecoverable history gap was reported; cleared on recovery. */
    queueHistoryGapSince?: string;
  }>;
  queuedEvents?: GitHubPullRequestWatcherEvent[];
  consumeAfterQueuedDeliveries?: boolean;
  /** Same as {@link AppAdvisorGitHubWatcherRuntimeState.rateLimitedUntil}. */
  rateLimitedUntil?: string;
  /**
   * Set when a pull request became inaccessible in the same cycle that
   * siblings settled: their queued events are delivered first, then the
   * watcher fails with this source error instead of firing.
   */
  sourceFailure?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
    events: GitHubPullRequestWatcherEvent[];
  };
};

/**
 * Union of all backend-only watcher runtime states, discriminated by `kind`.
 * See the contract rule on {@link AppAdvisorGitHubWatcherRuntimeState}: no
 * variant may cross the renderer IPC or provider boundary.
 */
export type AppAdvisorWatcherRuntimeState =
  | LocalWatcherRuntimeState
  | AppAdvisorGitHubWatcherRuntimeState
  | AppAdvisorGitHubPullRequestWatcherRuntimeState
  | AppAdvisorAutomationRunRuntimeState;

/**
 * Canonical persisted record for a single App Advisor watcher. The
 * main-process scheduler is the owner; renderer consumers receive a slimmer
 * {@link AppAdvisorWatcherSummary} via the IPC bridge.
 *
 * `dedupeKey` is computed deterministically by the backend from the watcher's
 * trigger + target. The renderer must treat it as opaque — never derive it
 * client-side. `createdByToolUseId` is never sent to providers or the
 * renderer. Its presence records agent-created provenance for the scoped
 * `DeleteWatchers` provider tool; the opaque value itself is diagnostic and
 * is not used as an ownership identity.
 *
 * `runtimeState` and `failureKind` are backend-only: they are declared here so
 * the persistence layer is typed, but never cross the IPC boundary.
 * `failureKind` surfaces to the UI only as a status label (frontend plan).
 * The watcher file/record `version` stays `1`; these GitHub target/runtime
 * fields are an additive change that keeps existing records readable.
 */
export interface AppAdvisorWatcher {
  /** Inherited from the source, never current navigation. */
  executionContext?: string;
  version: 1;
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  target: AppAdvisorWatcherTarget;
  destination: AppAdvisorWatcherDestination;
  followUpInstruction?: string;
  createdAt: string;
  updatedAt: string;
  firedAt?: string;
  deliveryError?: string;
  dedupeKey: string;
  createdByToolUseId?: string;
  /**
   * Backend-only: the Bots that started the turn that armed this watcher in
   * a Bot chat (CAN-10162 C3). Its command and deliveries act no higher than
   * their lowest current mode. Validated when read: anything but a set is the
   * Read-only floor; absent (armed before C3, or outside a Bot chat) is none.
   */
  botModeOrigins?: StoredBotModeOrigins;
  /** Backend-only durable local delivery, retried with the same id after restart. */
  pendingLocalDelivery?: {
    deliveryId: string;
    text: string;
    hiddenContextText: string;
    firedKind: string;
    consume: boolean;
    pipelineTransitionKey?: string;
    pipelineExecutionId?: string;
    /**
     * The owner a cloud run was recorded with when the queued notice was
     * observed (CAN-6391): its delivery is authorized as that owner's, not
     * as whoever owns the project when it is retried.
     */
    cloudRunOwner?: string;
    /**
     * Set when the queued message is an App Advisor prompt automation run, so
     * a retry stays gated by project-agent access even if the automation's
     * action changes before delivery.
     */
    appAdvisorPrompt?: true;
  };
  /** Last acknowledged pause per execution. Prevents startup from repeating it. */
  observedPipelinePauses?: Record<string, string>;
  /** Backend-only scope whose path and environment were approved to execute. */
  executionScope?: {
    projectId: string;
    worktreeId: string;
    /** Immutable persisted identity; prevents delete/recreate reuse. */
    createdAt: string;
  };
  /** Backend-only. Never serialized to the renderer or providers. */
  runtimeState?: AppAdvisorWatcherRuntimeState;
  /** Backend-only. Surfaces to the UI only as a status label. */
  failureKind?: 'delivery' | 'source';
}

export interface AppAdvisorWatcherSummary {
  /** Computed access availability; never stored in the watcher record. */
  availability?: ChatWatcherAvailability;
  /**
   * Canonical address of a chat watcher's target, for Advisor `watcher.list`
   * and `watcher.get`. Present only when the target is currently authorized;
   * omitted with any unavailable `availability`.
   */
  canonicalTarget?:
    | { projectId: string; taskId?: string; chatId?: string }
    | { botId: string; taskId?: string; chatId?: string };
  localProgress?: {
    attempts: number;
    nextAttemptAt: string;
    outcome?: 'success' | 'failure';
    reason?: string;
  };
  id: string;
  trigger: AppAdvisorWatcherTriggerType;
  status: AppAdvisorWatcherStatus;
  label: string;
  target: AppAdvisorWatcherTarget;
  destination: AppAdvisorWatcherDestination;
  /**
   * Set when a managed delegate created the watcher. `destination` still names
   * the delegate's root chat, which lists the watcher.
   */
  ownerDelegate?: AppAdvisorWatcherOwnerDelegate;
  followUpInstruction?: string;
  createdAt: string;
  /** Last change to the watcher, such as arming it again for a next turn. */
  updatedAt?: string;
  /** Terminal transition time, present in completed-history projections. */
  completedAt?: string;
  firedAt?: string;
  deliveryError?: string;
  /**
   * Distinguishes a delivery failure (the watcher fired but the subscribing
   * chat could not be notified) from a source failure (the watched resource
   * became inaccessible). Populated by the main process for
   * `github_workflow_runs` watchers; surfaces to the UI only as a status
   * label. Absent for every watcher without a classified failure.
   */
  failureKind?: 'delivery' | 'source';
  /**
   * Bounded per-run progress for `github_workflow_runs` watchers: the last
   * observed run state and, when the watcher follows job completions, the job
   * cursors. Derived from the backend-only runtime state on every summary so
   * the chat Agent activity card mirrors the watcher's own polling without an
   * extra GitHub request. Absent for every other watcher kind.
   */
  githubProgress?: {
    runs: GitHubWorkflowRunWatchProgress[];
  };
  /**
   * Each watched pull request's last snapshot, for `github_pull_requests`
   * watchers: the background drawer lists them from this. Absent for every
   * other watcher kind.
   */
  githubPullRequestProgress?: {
    pullRequests: GitHubPullRequestWatchProgress[];
  };
  /**
   * Set while a GitHub watcher's reads are held back by a GitHub rate limit
   * or the desktop quota reserve: the ISO time polling resumes. The watcher
   * stays active; the next successful read clears it.
   */
  githubRateLimitedUntil?: string;
}
