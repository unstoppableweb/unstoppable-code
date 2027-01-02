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

export type AppAdvisorWatcherTriggerType = AgentWatcherTriggerType;

export type AppAdvisorWatcherStatus =
  | 'active'
  | 'firing'
  | 'fired'
  | 'delivery_failed';

export type AppAdvisorPipelineTerminalStatus =
  | 'success'
  | 'failure'
  | 'cancelled';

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

export interface AppAdvisorWatcherDestination {
  projectId: string;
  worktreeId: string;
  chatId: string;
  chatTitle?: string;
  delegationId?: string;
  delegationDescription?: string;
  delegationDepth?: number;
}

export interface AppAdvisorWatcherOwnerDelegate {
  delegationId: string;
  description?: string;
  depth?: number;
}

export type AppAdvisorAutomationRunRuntimeState = {
  kind: 'automation_run';
  pendingCorrelation: {
    runId: string;
    activityName: string;
    manual: boolean;
    recordedAt: string;
    chat?: {
      scope: 'worktree' | 'standalone';
      projectId: string;
      worktreeId?: string;
      chatId: string;
      turnUserMessageId?: string;
    };
    pipelineExecutionId?: string;
  };
};

export type AppAdvisorGitHubWatcherRuntimeState = {
  kind: 'github_workflow_runs';
  items: Array<{
    key: string;
    runAttempt: number;
    last: GitHubWorkflowRunSnapshot;
    jobs?: GitHubWorkflowJobSnapshot[];
    definition?: GitHubWorkflowDefinitionGraph;
    settledAt?: string;
  }>;
  queuedEvents?: GitHubWorkflowWatcherEvent[];
  consumeAfterQueuedDeliveries?: boolean;
  rateLimitedUntil?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
    heldSince?: string;
  } & (
    | {
        events: GitHubWorkflowWatcherEvent[];
        transitions?: never;
      }
    | {
        transitions: GitHubWorkflowRunTransition[];
        events?: never;
      }
  );
};

export type AppAdvisorGitHubPullRequestWatcherRuntimeState = {
  kind: 'github_pull_requests';
  items: Array<{
    key: string;
    last: GitHubPullRequestSnapshot;
    settledAt?: string;
    settledAs?: 'merged' | 'closed';
    queueCursor?: PrMergeQueueCursor;
    queuePendingExit?: PrMergeQueuePendingExit;
    queueHistoryGapSince?: string;
  }>;
  queuedEvents?: GitHubPullRequestWatcherEvent[];
  consumeAfterQueuedDeliveries?: boolean;
  rateLimitedUntil?: string;
  sourceFailure?: string;
  pendingDelivery?: {
    eventId: string;
    observedAt: string;
    consumeAfterDelivery: boolean;
    attempts: number;
    nextAttemptAt: string;
    heldSince?: string;
    events: GitHubPullRequestWatcherEvent[];
  };
};

export type AppAdvisorWatcherRuntimeState =
  | LocalWatcherRuntimeState
  | AppAdvisorGitHubWatcherRuntimeState
  | AppAdvisorGitHubPullRequestWatcherRuntimeState
  | AppAdvisorAutomationRunRuntimeState;

export interface AppAdvisorWatcher {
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
  botModeOrigins?: StoredBotModeOrigins;
  botModeOriginsRequired?: true;
  pendingLocalDelivery?: {
    deliveryId: string;
    text: string;
    hiddenContextText: string;
    firedKind: string;
    consume: boolean;
    heldSince?: string;
    pipelineTransitionKey?: string;
    pipelineExecutionId?: string;
    cloudRunOwner?: string;
    appAdvisorPrompt?: true;
  };
  observedPipelinePauses?: Record<string, string>;
  executionScope?: {
    projectId: string;
    worktreeId: string;
    createdAt: string;
  };
  runtimeState?: AppAdvisorWatcherRuntimeState;
  failureKind?: 'delivery' | 'source';
}

export interface AppAdvisorWatcherSummary {
  availability?: ChatWatcherAvailability;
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
  waiting?: boolean;
  label: string;
  target: AppAdvisorWatcherTarget;
  destination: AppAdvisorWatcherDestination;
  ownerDelegate?: AppAdvisorWatcherOwnerDelegate;
  followUpInstruction?: string;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  firedAt?: string;
  deliveryError?: string;
  failureKind?: 'delivery' | 'source';
  githubProgress?: {
    runs: GitHubWorkflowRunWatchProgress[];
  };
  githubPullRequestProgress?: {
    pullRequests: GitHubPullRequestWatchProgress[];
  };
  githubRateLimitedUntil?: string;
}
