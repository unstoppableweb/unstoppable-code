import type { PipelineRepairShareTarget } from '../capability-package-repair';
import type { UnifiedEntryRef } from '../unified-entry';
import type { PipelineExecutionScope } from '../pipelines';
import type { SkillShareScope } from '../skills';
import type {
  GitHubWorkflowDefinitionGraph,
  GitHubWorkflowJobSnapshot,
  GitHubWorkflowRunState,
} from '../github-workflows';

export type AgentArtifactNavigationRequest =
  | {
      kind: 'pipeline_editor';
      pipelineId: string;
      source: 'bundled' | 'user' | 'curated' | 'project' | 'shared';
      projectId?: string;
      worktreeId?: string;
      repoId?: string;
      sharedRemoteId?: string;
    }
  | {
      kind: 'pipeline_execution';
      executionId: string;
      projectId: string;
      worktreeId: string;
      jobId?: string;
    }
  | {
      kind: 'worktree_chat';
      projectId: string;
      worktreeId: string;
      chatId?: string;
    }
  | {
      kind: 'installed_skill';
      sourceId: string;
      skillName: string;
      filePath?: string;
    }
  | { kind: 'shared_skill'; skillId: string }
  | {
      kind: 'automation_editor';
      activityId: string;
      section?: 'definition' | 'trigger' | 'runs';
      runId?: string;
    }
  | { kind: 'agent_editor'; agentId: string }
  | { kind: 'shared_agent'; agentId: string }
  | { kind: 'capability_entry'; entry: UnifiedEntryRef }
  | { kind: 'external_url'; url: string }
  | {
      kind: 'github_workflow_run';
      repository: string;
      runId: string;
      htmlUrl: string;
    };

export type BotDecisionNavigationRequest = {
  kind: 'bot_decision';
  decisionId: string;
};

export type AppNavigationRequest =
  | AgentArtifactNavigationRequest
  | BotDecisionNavigationRequest;

export type SkillViewerDeepLink =
  | {
      kind: 'installed';
      sourceId: string;
      skillName: string;
      filePath?: string;
    }
  | { kind: 'shared'; skillId: string };

export type AgentResourceErrorCode =
  | 'read_only_source'
  | 'missing_capability'
  | 'authentication_failed'
  | 'authorization_conflict'
  | 'validation_failed'
  | 'stale_content_hash'
  | 'not_found'
  | 'navigation_failed'
  | 'advisor_access_disabled'
  | 'owner_context_unavailable';

export interface NormalizedAgentResourceError {
  code: AgentResourceErrorCode;
  message: string;
  retryable: boolean;
}

export type AgentResourceRetrySemantics =
  | 'idempotent'
  | 'reconcile_before_retry'
  | 'distinct_execution_on_success'
  | 'existing_delete_semantics'
  | 'not_specified';

export type NormalizedAgentArtifactNavigationError =
  NormalizedAgentResourceError;

export type AgentArtifactNavigationResponse =
  | { ok: true }
  | { ok: false; error: NormalizedAgentArtifactNavigationError };

export interface BaseAgentArtifactReceiptV1 {
  version: 1;
  kind:
    | 'pipeline'
    | 'skill'
    | 'automation'
    | 'pipeline_run'
    | 'github_workflow_run'
    | 'automation_run'
    | 'agent'
    | 'capability_reference';
  operation: string;
  dedupeKey: string;
  aliases?: string[];
  createdAt: string;
  changedFields?: AgentArtifactChangedField[];
}

export interface PipelineArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  shareTarget?: PipelineRepairShareTarget;
  kind: 'pipeline';
  source: 'bundled' | 'user' | 'curated' | 'project' | 'shared';
  localId?: string;
  sharedRemoteId?: string;
  name: string;
  description?: string;
  enabled: boolean;
  scopes: PipelineExecutionScope[];
  runModes: Array<'dispatch' | 'plan_ready' | 'task_ready'>;
  jobCount: number;
  stepCount: number;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'pipeline_editor' }
  >;
}

export interface SkillArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'skill';
  source: 'installed' | 'shared';
  sourceId?: string;
  installedName?: string;
  sharedSkillId?: string;
  name: string;
  description?: string;
  shareScope?: SkillShareScope;
  owner?: {
    type: 'user' | 'team' | 'organization';
    id: string;
    name?: string;
  };
  canUpdate: boolean;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'installed_skill' | 'shared_skill' }
  >;
}

export interface AutomationArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'automation';
  activityId: string;
  name: string;
  enabled: boolean;
  running: boolean;
  schedule: string;
  nextRunAt?: string;
  actionKind: string;
  targetSummary: string;
  ifCommandConfigured: boolean;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'automation_editor' }
  >;
}

export interface PipelineRunArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'pipeline_run';
  executionId: string;
  pipelineId: string;
  pipelineName: string;
  initialStatus: 'pending' | 'running' | 'paused';
  queuedAt: string;
  startedAt?: string;
  projectId: string;
  worktreeId: string;
  repoId?: string;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'pipeline_execution' }
  >;
}

export interface GitHubWorkflowRunArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'github_workflow_run';
  watcherId: string;
  repository: string;
  runId: string;
  runAttempt: number;
  workflowName?: string;
  runNumber?: number;
  htmlUrl: string;
  state: GitHubWorkflowRunState;
  startedAt?: string;
  observedAt: string;
  jobs?: GitHubWorkflowJobSnapshot[];
  definition?: GitHubWorkflowDefinitionGraph;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'github_workflow_run' }
  >;
}

export type AgentArtifactReceiptV1 =
  | PipelineArtifactReceiptV1
  | SkillArtifactReceiptV1
  | AutomationArtifactReceiptV1
  | PipelineRunArtifactReceiptV1
  | GitHubWorkflowRunArtifactReceiptV1
  | AutomationRunArtifactReceiptV1
  | AgentDefinitionArtifactReceiptV1
  | CapabilityReferenceArtifactReceiptV1;

export type AgentArtifactCarryReceiptV1 =
  | PipelineRunArtifactReceiptV1
  | GitHubWorkflowRunArtifactReceiptV1;

export type AgentArtifactSuccessResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> = T & { agentArtifacts: AgentArtifactReceiptV1[] };

export type AgentArtifactSuccessResponse<
  T extends Record<string, unknown> = Record<string, unknown>,
> = { ok: true; result: AgentArtifactSuccessResult<T> };

export type AgentArtifactCarryByTurn = Record<
  string,
  AgentArtifactCarryReceiptV1[]
>;

export * from './validation';
export * from './collapse';
export * from './placement';

export type AutomationRunStatus =
  | 'running'
  | 'success'
  | 'failure'
  | 'skipped'
  | 'canceled'
  | 'missed';
export type AutomationRunTrigger = 'scheduled' | 'manual' | 'catch_up';
export type AutomationSkipReason =
  | 'if_command_exit'
  | 'idempotency'
  | 'already_running'
  | 'host_unavailable';
export type AutomationFailureReason =
  | 'workflow_limit'
  | 'memory_pressure'
  | 'access_removed'
  | 'service_unavailable'
  | 'artifact_not_published'
  | 'no_credits';
export function isAutomationFailureReason(
  value: unknown,
): value is AutomationFailureReason {
  return (
    value === 'workflow_limit' ||
    value === 'memory_pressure' ||
    value === 'access_removed' ||
    value === 'service_unavailable' ||
    value === 'artifact_not_published' ||
    value === 'no_credits'
  );
}
export const AGENT_ARTIFACT_CHANGED_FIELDS = [
  'name',
  'description',
  'enabled',
  'schedule',
  'action',
  'ifCommand',
  'instructions',
  'baseModel',
  'pluginSelections',
  'content',
  'shareScope',
] as const;
export type AgentArtifactChangedField =
  (typeof AGENT_ARTIFACT_CHANGED_FIELDS)[number];
export type CapabilityItemKind =
  | 'skill'
  | 'pipeline'
  | 'automation'
  | 'agent'
  | 'plugin'
  | 'mcp-server'
  | 'collection';

export interface AutomationRunArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'automation_run';
  activityId: string;
  runId: string;
  name: string;
  status: AutomationRunStatus;
  trigger: AutomationRunTrigger;
  skipReason?: AutomationSkipReason;
  scheduledFor: string;
  startedAt: string;
  completedAt?: string;
  durationMs?: number;
  executionId?: string;
  chatId?: string;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'automation_editor' }
  >;
}
export interface AgentDefinitionArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'agent';
  source: 'local' | 'shared';
  agentId: string;
  name: string;
  description?: string;
  model?: string;
  navigationTarget: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'agent_editor' | 'shared_agent' }
  >;
}
export interface CapabilityReferenceArtifactReceiptV1 extends BaseAgentArtifactReceiptV1 {
  kind: 'capability_reference';
  itemKind: CapabilityItemKind;
  source: string;
  sourceId: string;
  name: string;
  description?: string;
  sourceLabel: string;
  state: 'installed' | 'available' | 'needs-auth' | 'unknown';
  relation: 'found' | 'recommended';
  reason?: string;
  navigationTarget: AgentArtifactNavigationRequest;
}
