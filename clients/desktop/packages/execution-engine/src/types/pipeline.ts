import type { PipelineData } from '@canopy/pipeline-interop/stored-pipelines';
import type {
  PipelineSandboxErrorCode,
  WorkerPipelineSurvivalAssessment,
} from '@canopy/protocol/canopy-core';
import type { AutomationFailureReason } from '@canopy/protocol/agent-artifacts';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import type { PublicShareVersion } from '@canopy/protocol/sharing';
import type {
  PipelineScalar,
  PipelineJsonValue,
  PipelineMatrixCombination,
  LogFormatHint,
  Step,
  NormalizedJob,
  NormalizedPipeline,
  Pipeline,
  PipelineInputValue,
} from '@canopy/pipeline-interop/document';
export type {
  PipelineScopeConfig,
  PipelineScalar,
  PipelineIntegerOrExpression,
  PipelineJsonValue,
  PipelineMatrixCombination,
  PipelineMatrixAxis,
  PipelineMatrixDefinition,
  JobStrategy,
  ShellType,
  LogFormatHint,
  RunDefaults,
  PipelineDefaults,
  PipelineRunTarget,
  Step,
  Job,
  NormalizedStep,
  NormalizedJob,
  NormalizedMatrixStrategy,
  NormalizedPipeline,
  PipelineDependencyAffectedStep,
  NormalizedPipelineDependency,
  PipelineDispatchTrigger,
  PipelinePlanReadyTrigger,
  PipelineTaskReadyTrigger,
  PipelineTriggerConfig,
  PipelineTrigger,
  Pipeline,
  PipelinePluginDefault,
  PipelinePluginCollection,
  PipelineInlineModelAliasDefaults,
  PipelineAgentModelAliasDefaults,
  PipelineModelAliasDefaults,
  PipelineModelAlias,
  PipelineInputValue,
  PauseInputType,
  PipelineInputType,
  PipelineInputDef,
  PipelineAssetInstallMode,
  PipelineAssetDeclaration,
  NormalizedPipelineAssetDeclaration,
} from '@canopy/pipeline-interop/document';
export type {
  ApprovePipelineBrowserStepsRequest,
  ApprovePipelineForSchedulesRefusal,
  ApprovePipelineForSchedulesRequest,
  ApprovePipelineForSchedulesResult,
  IPCResult,
  IPCResultWithAppError,
  IPCResultWithOutcome,
  PipelineData,
  PipelineDraftReconciliation,
  PipelineIndex,
  PipelinePromotedReconciliation,
  PipelinePromotedReconciliationReason,
  PipelineSaveInput,
  PipelineScheduleApproval,
} from '@canopy/pipeline-interop/stored-pipelines';
export {
  parseLogFormatHint,
  getTriggerTypes,
  normalizeNeeds,
  getJobOrder,
} from '@canopy/pipeline-interop/document';
import { PIPELINE_EXECUTION_SCOPES } from '@canopy/protocol/pipelines';
import type {
  PipelineDependency,
  PipelineDependencyFallback,
  PipelineDependencyInput,
  PipelineDependencyKind,
} from '@canopy/protocol/pipelines';
import type {
  PipelineDistributionMode,
  PipelinePackageEnvironmentRequirement,
  PipelinePackageManifestV1,
  PipelinePackagePublisherNote,
  PipelinePackageResource,
  PipelinePackageBinding,
  PipelinePackageStepBinding,
  PipelinePackageSubjectBinding,
  PipelinePackageSummary,
} from '@canopy/protocol/pipelines';
import type {
  CanopyOrganizationSummary as ProtocolCanopyOrganizationSummary,
  CanopyTeamSummary as ProtocolCanopyTeamSummary,
  ListSharedPipelinesResponse as ProtocolListSharedPipelinesResponse,
  ListSharedOrganizationsResponse as ProtocolListSharedOrganizationsResponse,
  ListSharedTeamsResponse as ProtocolListSharedTeamsResponse,
  PipelineExecutionScope,
  PipelineIndexEntry,
  PipelineInfo,
  PipelineShareOwner as ProtocolPipelineShareOwner,
  PipelineShareScope as ProtocolPipelineShareScope,
  PipelineTriggerType,
  SharedPipelineDetail as ProtocolSharedPipelineDetail,
  SharedPipelinePublicShareInfo as ProtocolSharedPipelinePublicShareInfo,
  SharedPipelineSummary as ProtocolSharedPipelineSummary,
  SharedPipelineTriggerType as ProtocolSharedPipelineTriggerType,
} from '@canopy/protocol/pipelines';

export { PIPELINE_EXECUTION_SCOPES };
export type {
  PipelineExecutionScope,
  PipelineIndexEntry,
  PipelineInfo,
  PipelineTriggerType,
};

export type {
  PipelineDependency,
  PipelineDependencyFallback,
  PipelineDependencyInput,
  PipelineDependencyKind,
  PipelineDistributionMode,
  PipelinePackageEnvironmentRequirement,
  PipelinePackageManifestV1,
  PipelinePackagePublisherNote,
  PipelinePackageResource,
  PipelinePackageBinding,
  PipelinePackageStepBinding,
  PipelinePackageSubjectBinding,
  PipelinePackageSummary,
};

export type {
  PipelinePackageAnalysisBlocker,
  PipelinePackageAnalysisState,
  PipelinePackageAnalysisSummary,
  PipelinePackageBlockerCode,
  PipelinePackageInvocationDismissal,
  PipelinePackageLimit,
  PipelinePackagePackagedPipeline,
  PipelinePackageProgressEvent,
  PipelinePackagePromptSpan,
  PipelinePackageReferenceDismissal,
  PipelinePackageWithheldFile,
  PipelinePackageWithheldReason,
  CapabilityPackageWithheldMemberFile,
} from '@canopy/protocol/pipelines';
import type {
  PipelinePackageInvocationDismissal,
  PipelinePackageReferenceDismissal,
} from '@canopy/protocol/pipelines';

export interface RepoLocalInvocableEntry {
  id: string;
  provider: 'claude';
  kind: 'plugin_command' | 'standalone_skill';
  invocationKey: string;
  displayName: string;
  sourceLabel: string;
}

export interface RepoLocalInvocableIndex {
  entries: RepoLocalInvocableEntry[];
  scannedDirectories: string[];
}

export interface PipelinePackageExecutionSnapshot {
  digest: string;
  pipelineContentHash: string;
  cachedPackagePath: string;
  bindings: PipelinePackageBinding[];
  capturedAt: string;
}

interface PipelinePackageInstallRecordCommonV1 {
  localPipelineId: string;
  originExternalId?: string;
  pipelineContentHash: string;
  installedAt: string;
}

export type CapabilityPackageInstallOwner =
  | { kind: 'pipeline'; localPipelineId: string }
  | { kind: 'automation'; localAutomationId: string }
  | { kind: CapabilityPackageInstallOwnerKind; localId: string };

export type CapabilityPackageInstallOwnerKind =
  | 'skill'
  | 'agent'
  | 'collection'
  | 'blueprint'
  | 'shared-container';

interface CapabilityPackageInstallRecordCommonV1 {
  owner: CapabilityPackageInstallOwner;
  originExternalId?: string;
  localContentHash?: string;
  pipelineContentHash: string;
  installedAt: string;
  supportingFilesComplete?: boolean;
}

export type CapabilityPackageInstallRecordV1 =
  | (CapabilityPackageInstallRecordCommonV1 & {
      distributionMode?: 'package';
      packageDigest: string;
    })
  | (CapabilityPackageInstallRecordCommonV1 & {
      distributionMode: 'definition_only';
      packageDigest?: never;
    });

export type PipelinePackageInstallRecordV1 =
  | (PipelinePackageInstallRecordCommonV1 & {
      distributionMode?: 'package';
      packageDigest: string;
    })
  | (PipelinePackageInstallRecordCommonV1 & {
      distributionMode: 'definition_only';
      packageDigest?: never;
    });

export interface PipelinePackageReadiness {
  status: 'ready' | 'setup_required' | 'invalid';
  distributionMode?: 'package' | 'definition_only';
  requirements: Array<
    PipelinePackageEnvironmentRequirement & {
      status: 'available' | 'missing' | 'unknown';
      detail?: string;
    }
  >;
  publisherNotes?: PipelinePackagePublisherNote[];
  includedResources?: Array<
    Pick<PipelinePackageResource, 'id' | 'displayName' | 'kind'> & {
      executableFiles?: string[];
    }
  >;
}

export interface PipelinePackageAnalyzeRequest {
  sourcePipeline?: PipelineShareSource;
  rawPipeline: string;
  pipelineId?: string;
  worktree?: { projectId: string; worktreeId: string; repoId?: string };
  dismissedInvocations?: PipelinePackageInvocationDismissal[];
  dismissedReferences?: PipelinePackageReferenceDismissal[];
  selectedOptionalResourceIds?: string[];
}

export interface PipelinePackageCancelAnalysisRequest {
  analysisId: string;
}

export interface PipelinePackageCreateSharedRequest extends SharedPipelineWriteRequest {
  remoteId?: string;
  distributionMode: 'package';
  analysisId: string;
  selectedOptionalResourceIds: string[];
}

export interface PipelinePackageReadinessRequest {
  pipeline: PipelineLookupRequest;
}

export type PipelinePackageInstallRequest = {
  externalId: string;
  expectedPipelineContentHash: string;
} & (
  | {
      expectedDistributionMode: 'package';
      expectedPackageDigest: string;
    }
  | {
      expectedDistributionMode: 'definition_only';
      expectedPackageDigest?: never;
    }
);

export type PipelinePackageInstallResult =
  | {
      localPipelineId: string;
      distributionMode: 'package';
      packageDigest: string;
      resourceCount: number;
    }
  | {
      localPipelineId: string;
      distributionMode: 'definition_only';
      resourceCount: 0;
    };

import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { ModelHarness } from './model-harnesses';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type {
  AgentModelConfig,
  ChatTabPluginSelections,
} from '../execution-types';
import type { UsageInitiationSource } from './observability';

export type MatrixContext = Record<string, PipelineJsonValue>;

export interface MaterializedJob extends Omit<NormalizedJob, 'strategy'> {
  physical_job_id: string;
  logical_job_id: string;
  matrix?: {
    index: number;
    total: number;
    values: PipelineMatrixCombination;
  };
  artifact_locator?: {
    job_id: string;
    matrix_child_id?: string;
  };
}

export interface JobGroupResult {
  job_id: string;
  kind: 'single' | 'matrix';
  expansion: 'pending' | 'expanded' | 'failure';
  variant_job_ids: string[];
  status: JobResult['status'];
  conclusion?: StepConclusion;
  outcome?: StepConclusion;
  error?: string;
  started_at?: string;
  completed_at?: string;
  resolved_max_parallel?: number;
  fail_fast?: boolean;
  legacy_foreach_v7?: boolean;
}

export {
  getTriggerInputDefs,
  setTriggerInputDefs,
  setTriggerTypes,
} from '@canopy/pipeline-interop/document';

export interface PipelineInlineModelAliasPreference {
  mode: 'inline';
  base: string;
  instructions?: string;
  plugin_collection_id?: string;
}

export interface PipelineAgentModelAliasPreference {
  mode: 'agent';
  agent_id: string;
  base?: string;
}

export interface PipelineResetModelAliasPreference {
  mode: 'reset';
}

export type PipelineModelAliasPreference =
  | PipelineInlineModelAliasPreference
  | PipelineAgentModelAliasPreference
  | PipelineResetModelAliasPreference;

export type PipelinePreferenceLocator =
  | {
      type: 'stored';
      source: 'bundled' | 'user' | 'curated';
      value: string;
      contentHash?: string;
    }
  | {
      type: 'file';
      value: string;
    }
  | {
      type: 'shared';
      value: string;
    };

export interface PipelinePluginCollectionPreference {
  disabledDefaultKeys: string[];
  extraSelections: ChatTabPluginSelections;
}

export interface PipelinePluginDefaultPreviewItem {
  defaultKey: string;
  collectionId: string;
  kind: 'skill' | 'plugin';
  required: boolean;
  enabledByDefault: boolean;
  matchState: 'matched' | 'unmatched';
  matchedCatalogKey?: string;
  displayName: string;
  displayDescription: string;
  displaySource: string;
  displaySourceSubtitle?: string;
  warning?: string;
}

export interface ResolvedPipelinePluginCollectionSnapshot {
  selections: ChatTabPluginSelections;
  chatSelections?: ChatTabPluginSelections;
  sourceCollectionIds?: string[];
  mcpServers?: Record<string, unknown>;
  missingOptionalDefaults: Array<{ defaultKey: string; warning: string }>;
  unresolvedRequiredDefaults: Array<{ defaultKey: string; error: string }>;
}

export interface ResolvePluginCollectionsRequest {
  pipeline: Pipeline | { yaml: string };
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  requireReadablePreferences?: boolean;
  expectedSavedWorkflow?: {
    content: PipelineData['content'];
    resolveSendAs?: false;
    schedules: readonly {
      id: string;
      updatedAt: string;
      enabled: boolean;
      executionLocation: string;
      cloudScheduleId: string | null;
      cloudRevision: number | null;
      inputs: Readonly<Record<string, string>>;
    }[];
    retainedScheduleInputs?: Readonly<Record<string, string>>;
    info: Pick<
      PipelineInfo,
      'id' | 'source' | 'remoteId' | 'revision' | 'readonly' | 'canUpdate'
    >;
  };
  draftPreferences?: Record<string, PipelinePluginCollectionPreference>;
}

export interface ResolvePluginCollectionsResponse {
  verifiedSavedWorkflow?: true;
  previewItems: PipelinePluginDefaultPreviewItem[];
  effectivePreferences: Record<string, PipelinePluginCollectionPreference>;
  validation: {
    hasBlockingErrors: boolean;
    messages: Array<{
      collectionId?: string;
      severity: 'error' | 'warning';
      text: string;
    }>;
  };
}

export interface SavePluginCollectionPreferencesRequest {
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  preferences: Record<string, PipelinePluginCollectionPreference>;
  basePreferences?: Record<string, PipelinePluginCollectionPreference>;
}

export type SavePluginCollectionPreferencesResponse =
  | {
      ok: true;
      preferences?: Record<string, PipelinePluginCollectionPreference>;
      merged?: boolean;
    }
  | { ok: false; reason: 'missing-locator' };

export interface LoadModelAliasPreferencesRequest {
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
}

export interface LoadModelAliasPreferencesResponse {
  preferences: Record<string, PipelineModelAliasPreference>;
}

export interface SaveModelAliasPreferencesRequest {
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  preferences: Record<string, PipelineModelAliasPreference>;
  aliasIds?: string[];
  basePreferences?: Record<string, PipelineModelAliasPreference>;
}

export type SaveModelAliasPreferencesResponse =
  | {
      ok: true;
      preferences?: Record<string, PipelineModelAliasPreference>;
      merged?: boolean;
    }
  | { ok: false; reason: 'missing-locator' };

import type {
  PauseInputField,
  PauseInputRequest,
} from '@canopy/pipeline-interop/pause-input-validation';
export type { PauseInputField, PauseInputRequest };

export interface ActionInputDef {
  description?: string;
  required?: boolean;
  default?: PipelineScalar;
}

export interface ActionOutputDef {
  description?: string;
  value?: string;
}

export interface NodeActionRuns {
  using: 'node';
  main: string;
}

export interface PythonActionRuns {
  using: 'python';
  main: string;
}

export interface TsxActionRuns {
  using: 'tsx';
  main: string;
}

export interface CompositeActionRuns {
  using: 'composite';
  steps: Step[];
}

export interface PipelineActionRuns {
  using: 'pipeline';
}

export interface HostActionNodeFallback {
  using: 'node';
  main: string;
}

export interface HostActionRuns {
  using: 'host';
  fallback?: HostActionNodeFallback;
}

export type ActionRuns =
  | NodeActionRuns
  | PythonActionRuns
  | TsxActionRuns
  | CompositeActionRuns
  | PipelineActionRuns
  | HostActionRuns;

export interface ActionDefinition {
  name: string;
  description?: string;
  scopes: PipelineExecutionScope[];
  log_format_hint?: LogFormatHint;
  inputs?: Record<string, ActionInputDef>;
  outputs?: Record<string, ActionOutputDef>;
  runs: ActionRuns;
}

export type StepConclusion = 'success' | 'failure' | 'cancelled' | 'skipped';

export interface PipelineHookTriggerSource {
  kind: 'hook';
  hook_key: string;
  hook_label: string;
  trigger_name: string;
  target: 'project' | 'workspace-root' | 'workspace-repo';
  repo_id?: string;
  repo_name?: string;
  action_index: number;
  triggered_at: string;
}

export type PipelineTriggerSource = PipelineHookTriggerSource;

export interface PlanReadyEventData {
  plan_path: string;
  planId?: string;
}

export interface TaskReadyEventData {
  task_path: string;
  plan_path: string;
}

export interface CanopyEventData {
  plan_ready?: PlanReadyEventData;
  task_ready?: TaskReadyEventData;
}

export interface PlanReadyEventInput {
  plan_text?: string;
  plan_path?: string;
  planId?: string;
}

export interface TaskReadyEventInput {
  task_text?: string;
  task_path?: string;
  plan_path?: string;
  plan_text?: string;
}

export interface CanopyEventInput {
  plan_ready?: PlanReadyEventInput;
  task_ready?: TaskReadyEventInput;
}

export interface PlanReadyReplayData {
  plan_text: string;
}

export interface TaskReadyReplayData {
  task_text: string;
  plan_text?: string;
}

export interface CanopyReplayEventData {
  plan_ready?: PlanReadyReplayData;
  task_ready?: TaskReadyReplayData;
}

export interface ExecutionRerunContext {
  event_data?: CanopyReplayEventData;
}

export type PipelineStatusReasonKind =
  | 'provider_sign_in'
  | 'app_shutdown'
  | 'owner_lost'
  | 'host_rollover'
  | 'core_lost'
  | 'input_required'
  | 'action_paused'
  | 'provider_authentication_required'
  | 'provider_usage_limit'
  | 'provider_temporarily_unavailable';

export type PipelineStatusReasonCode =
  | 'provider_sign_in'
  | 'app_shutdown'
  | 'owner_lost'
  | 'host_rollover'
  | 'core_lost'
  | 'input_requested'
  | 'action_requested_pause'
  | 'authentication_failed'
  | 'unauthorized'
  | 'oauth_organization_forbidden'
  | 'http_401'
  | 'rate_limit'
  | 'usage_limit_exceeded'
  | 'credits_depleted'
  | 'http_429'
  | 'model_capacity'
  | 'server_overloaded'
  | 'internal_server_error'
  | 'http_5xx'
  | 'connection_failed'
  | 'stream_disconnected'
  | 'provider_timeout';

export interface PipelineStatusReasonSource {
  job_id: string;
  step_id: string;
  attempt: number;
  iteration: number;
  child_execution_id?: string;
  child_reason_id?: string;
}

export interface PipelineStatusReason {
  account_proxy_connection_id?: string;
  auto_resume_suppressed?: boolean;
  authentication_attempt_id?: string;
  id: string;
  kind: PipelineStatusReasonKind;
  code: PipelineStatusReasonCode;
  provider?: AgentProviderType;
  agent_harness?: ModelHarness;
  account_scope?: 'native' | 'ai_credits' | 'local';
  model?: string;
  detected_at: string;
  resets_at?: string;
  diagnostic_message?: string;
  source: PipelineStatusReasonSource;
}

export type PipelineStatusReasonSummary = Omit<
  PipelineStatusReason,
  'diagnostic_message'
>;

export interface AgentRecoveryCheckpoint {
  account_proxy_connection_id?: string;
  version: 1 | 2;
  reason_id: string;
  action: 'agent-prompt' | 'agent-resume';
  provider: AgentProviderType;
  harness?: ModelHarness;
  step_id?: string;
  session_id?: string;
  had_agent_activity: boolean;
  strategy: 'continue_session' | 'restart_step';
  recovery_count: number;
  paused_at: string;
  transcript_file?: string;
  failure_message: string;
}

export interface AgentRecoveryAttempt {
  reason: PipelineStatusReason;
  strategy: AgentRecoveryCheckpoint['strategy'];
  recovery_number: number;
  started_at: string;
  completed_at?: string;
  status: 'running' | 'paused' | 'success' | 'failure' | 'cancelled';
  log_file?: string;
}

export interface ResumeExecutionSelection {
  statusReasonIds?: string[];
}

export interface ExecutionStatePendingInput {
  job_id: string;
  step_id: string;
  request: PauseInputRequest;
}

export interface PipelinePauseCheckpoint {
  id: string;
  kind: 'input' | 'action';
  job_id: string;
  logical_job_id: string;
  step_id: string;
  attempt: number;
  iteration: number;
  detected_at: string;
  request?: PauseInputRequest;
}

export interface PipelinePauseResponse {
  checkpoint_id?: string;
  job_id: string;
  step_id: string;
  answers?: Record<string, PipelineScalar>;
}

export interface ActionStepProgress {
  definition: string;
  steps: Record<
    string,
    { outputs: Record<string, string>; outcome?: string; conclusion?: string }
  >;
  dynamic_env: Record<string, string>;
  active?: { step_id: string; progress?: ActionStepProgress };
}

export interface StepResult {
  status:
    | 'pending'
    | 'waiting_for_capacity'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped';
  conclusion?: StepConclusion;
  outcome?: StepConclusion;
  outputs: Record<string, string>;
  dynamic_env: Record<string, string>;
  started_at?: string;
  completed_at?: string;
  exit_code?: number;
  error?: string;
  failure_origin?: ExecutionFailureOrigin;
  failure_code?: ExecutionFailureCode;
  bot_mode_block?: BotModeStepBlock;
  log_file?: string;
  resolved_run?: string;
  log_format_hint?: LogFormatHint;
  agent_provider?: AgentProviderType;
  agent_harness?: ModelHarness;
  agent_account_type?: 'subscription';
  agent_model?: string;
  agent_runtime_model?: string;
  agent_model_config?: PipelineAgentModelConfig;
  model_alias?: string;
  model_alias_name?: string;
  model_alias_plugin_collection_ids?: string[];
  agentTerminalMode?: boolean;
  workerId?: string;
  workerQueued?: boolean;
  report_outputs?: ReportOutputs;
  input_request?: PauseInputRequest;
  pause_requested?: boolean;
  agent_recovery?: AgentRecoveryCheckpoint;
  agent_recovery_history?: AgentRecoveryAttempt[];
  recovery_count?: number;
  ledger_agent_session_id?: string;
  pause_reason?: PipelineStatusReason;
  pause_reasons?: PipelineStatusReason[];
  child_execution_id?: string;
  child_start_pending?: true;
  selected_child_reason_ids?: string[];
  child_pause?: PipelinePauseCheckpoint;
  child_pause_reason_id?: string;
  child_pause_responses?: PipelinePauseResponse[];
  action_progress?: ActionStepProgress;
  chat_send?: PipelineChatSendRecord;
  credits_refusal?: PipelineCreditsRefusal;
  failed_child_execution_id?: string;
}

export interface PipelineCreditsRefusal {
  billing_owner: string;
  sign_in_provider?: 'claude' | 'codex' | 'either';
}

export interface PipelineChatSendRecord {
  version: 1;
  address:
    | { kind: 'project'; projectId: string; taskId: string; chatId: string }
    | { kind: 'bot'; botId: string; taskId: string; chatId: string };
  userMessageId: string;
  queuedMessageId?: string;
  state: 'sent' | 'queued' | 'steered';
  chatCreated: boolean;
  acceptedAt: string;
  turnId?: string;
}

export interface RetryAttempt {
  attempt: number;
  status: JobResult['status'];
  conclusion?: StepConclusion;
  outcome?: StepConclusion;
  steps: Record<string, StepResult>;
  started_at?: string;
  completed_at?: string;
  iteration_history?: IterationSnapshot[];
}

export interface IterationSnapshot {
  iteration: number;
  status: JobResult['status'];
  conclusion?: StepConclusion;
  outcome?: StepConclusion;
  steps: Record<string, StepResult>;
  started_at?: string;
  completed_at?: string;
}

export interface ReportOutputs {
  report_file?: string;
  report_json_file?: string;
}

export interface JobResult {
  status:
    | 'pending'
    | 'queued'
    | 'waiting_for_capacity'
    | 'running'
    | 'restarting'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped';
  conclusion?: StepConclusion;
  outcome?: StepConclusion;
  steps: Record<string, StepResult>;
  outputs: Record<string, string>;
  started_at?: string;
  completed_at?: string;
  retry_count?: number;
  retry_history?: RetryAttempt[];
  iteration_count?: number;
  iteration_history?: IterationSnapshot[];
  report_outputs?: ReportOutputs;
}

export interface CuratedPipelineExecutionSource {
  key: string;
  contentHash: string;
  revision: number;
  cachedPipelinePath: string;
}

export interface SharedPipelineExecutionSource {
  type: 'shared';
  serverId: string;
  serverName: string;
  remoteId: string;
  cachedPipelinePath: string;
  fetchedAt: string;
}

export type ResolvedPipelineExecutionTarget =
  | { scope: 'global' }
  | { scope: 'directory'; path: string }
  | {
      scope: 'worktree';
      workspace_id: string;
      worktree_id: string;
      path: string;
      created: boolean;
    };

export interface PipelineTransientRetryState {
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  exhausted: boolean;
}

export interface ChildPipelineAuthorization {
  request: string;
  identity: string;
  contentHash: string;
}

export interface PipelineAgentChatAddress {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type PipelineExecutionInitiator =
  | { kind: 'user' }
  | { kind: 'hook' }
  | { kind: 'portal' }
  | {
      kind: 'automation';
      automationId: string;
      automationName?: string;
      ifCommandOutput?: string;
      background?: true;
      pairedDeviceId?: string;
    }
  | { kind: 'app_advisor'; chat?: PipelineAgentChatAddress }
  | { kind: 'agent'; chat: PipelineAgentChatAddress }
  | {
      kind: 'webhook';
      bindingId: string;
      runId: string;
      bindingName?: string;
    };

export type PipelineTurnOrigin = 'local' | 'remote' | 'unknown';

export interface PipelineAgentAuthor {
  chat: PipelineAgentChatAddress;
  recordedAt: string;
  botModeOrigins?: StoredBotModeOrigins;
  starterRecorded?: true;
  turnOrigin?: PipelineTurnOrigin;
}

export interface PipelineAssetExecutionContext {
  asset_paths: Record<string, string>;
  pipeline_data_dir?: string;
  assets_dir?: string;
}

export type ExecutionErrnoCode =
  | 'EACCES'
  | 'EPERM'
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'EIO'
  | 'ENOSPC'
  | 'EDQUOT'
  | 'EROFS'
  | 'EMFILE'
  | 'ENFILE'
  | 'EBUSY'
  | 'EAGAIN'
  | 'ETIMEDOUT';

export type ExecutionFailureOrigin = 'step' | 'engine' | 'host_port' | 'spawn';

export type ExecutionFailureCode =
  | ExecutionErrnoCode
  | 'Error'
  | 'TypeError'
  | 'RangeError'
  | 'ReferenceError'
  | 'SyntaxError'
  | 'EvalError'
  | 'URIError'
  | 'AggregateError'
  | 'AbortError'
  | 'unknown';

export type ExecutionPersistFailureCode =
  | ExecutionErrnoCode
  | 'write_refused_owned_by_other_process'
  | 'write_refused_owner_fenced'
  | 'write_refused_newer_version'
  | 'write_refused_unreadable'
  | 'write_refused_damaged_copy_failed'
  | 'lock_timeout'
  | 'unknown';

export interface PipelineLaunchPlace {
  readonly project_id?: string;
  readonly worktree_id?: string;
  readonly runtime?: 'pipeline';
}

export interface ExecutionState {
  survival_assessment?: WorkerPipelineSurvivalAssessment;
  execution_context?: string;
  initiator?: PipelineExecutionInitiator;
  initiator_unreadable?: true;
  paired_device_id?: string;
  agent_origin?: PipelineAgentChatAddress;
  bot_mode_origins?: StoredBotModeOrigins;
  strict_claude_launches?: readonly PipelineLaunchPlace[];
  child_pipeline_authorizations?: readonly ChildPipelineAuthorization[];
  authentication_pause?: { attempt_id: string; reason_ids: string[] };
  transient_retry?: PipelineTransientRetryState;
  shutdown_checkpoint?: { id: string; detected_at: string };
  superseded_by?: { execution_id: string; superseded_at: string };

  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
  id: string;
  pipeline_id: string;
  pipeline_snapshot: NormalizedPipeline;
  status:
    | 'pending'
    | 'running'
    | 'paused'
    | 'success'
    | 'failure'
    | 'cancelled';
  jobs: Record<string, JobResult>;
  job_definitions: Record<string, MaterializedJob>;
  job_groups: Record<string, JobGroupResult>;
  started_at: string;
  completed_at?: string;
  paused_at?: string;
  paused_ms?: number;
  owner_pid?: number;
  owner_start_identity?: string;
  owner_lease_epoch?: number;
  cwd: string;
  env: Record<string, string>;
  inputs: Record<string, PipelineInputValue>;
  pipeline_file_dir?: string;
  pipeline_source?: { cwd: string; filePath: string };
  pipeline_assets?: PipelineAssetExecutionContext;
  global_workspace_dir?: string;
  inputs_persisted?: boolean;
  event_name?: PipelineTriggerType;
  event_data?: CanopyEventData;
  model_config?: AgentModelConfig;
  codex_fast_mode_enabled?: boolean;
  repo_path?: string;
  execution_checkout_root?: string | null;
  project_id?: string;
  worktree_id?: string;
  planId?: string;
  plan_hash_before?: string;
  plan_hash_after?: string;
  error?: string;
  persist_failure_code?: ExecutionPersistFailureCode;
  failure_origin?: ExecutionFailureOrigin;
  failure_code?: ExecutionFailureCode;
  plan_persist_failure_code?: ExecutionFailureCode;
  report_outputs?: ReportOutputs;
  pending_input?: ExecutionStatePendingInput;
  pending_pauses: PipelinePauseCheckpoint[];
  status_reasons: PipelineStatusReason[];
  rerun_context?: ExecutionRerunContext;
  rerun_source_id?: string;
  portal_command_ids?: string[];
  parent_execution_id?: string;
  parent_step_id?: string;
  parent_attempt?: number;
  parent_iteration?: number;
  nesting_depth?: number;
  hidden?: boolean;
  trigger_source?: PipelineTriggerSource;
  initiation_source?: UsageInitiationSource;
  pipeline_preference_locator?: PipelinePreferenceLocator;
  plugin_collection_preferences?: Record<
    string,
    PipelinePluginCollectionPreference
  >;
  resolved_plugin_collections?: Record<
    string,
    ResolvedPipelinePluginCollectionSnapshot
  >;
  model_alias_preferences?: Record<string, PipelineModelAliasPreference>;
  shared_pipeline_source?: SharedPipelineExecutionSource;
  curated_pipeline_source?: CuratedPipelineExecutionSource;
  pipeline_package_snapshot?: PipelinePackageExecutionSnapshot;
  scope?: PipelineExecutionScope;
  target?: ResolvedPipelineExecutionTarget;
}

export interface ExecutionSummary {
  id: string;
  pipeline_id: string;
  pipeline_name: string;
  status: ExecutionState['status'];
  status_reasons: PipelineStatusReasonSummary[];
  started_at: string;
  completed_at?: string;
  paused_at?: string;
  paused_ms?: number;
  cwd: string;
  event_name?: PipelineTriggerType;
  project_id?: string;
  worktree_id?: string;
  planId?: string;
  plan_modified?: boolean;
  has_plan?: boolean;
  has_report?: boolean;
  rerun_source_id?: string;
  parent_execution_id?: string;
  parent_step_id?: string;
  parent_attempt?: number;
  parent_iteration?: number;
  child_count?: number;
  hidden?: boolean;
  trigger_source?: PipelineTriggerSource;
  execution_context?: string;
  initiator?: PipelineExecutionInitiator;
  bot_mode_block?: BotModeStepBlock;
}

export type PipelineAdvisorTurnKind = 'initial' | 'periodic' | 'final';

export type PipelineAdvisorHealthStatus =
  | 'healthy'
  | 'watch'
  | 'degraded'
  | 'blocked'
  | 'complete'
  | 'unknown';

export type PipelineAdvisorSeverity = 'info' | 'warning' | 'critical';

export interface PipelineAdvisorEta {
  status: 'available' | 'unknown' | 'complete';
  expectedCompletionAt?: string;
  remainingSeconds?: number;
  confidence: 'low' | 'medium' | 'high';
  rationale: string;
}

export interface PipelineAdvisorInefficiency {
  severity: PipelineAdvisorSeverity;
  title: string;
  evidence: string;
  recommendation?: string;
  relatedJobId?: string;
  relatedStepId?: string;
}

export interface PipelineAdvisorReport {
  version: 1;
  reportId: string;
  executionId: string;
  kind: PipelineAdvisorTurnKind;
  generatedAt: string;
  pipelineStatus: ExecutionState['status'];
  health: {
    status: PipelineAdvisorHealthStatus;
    score: number;
    summary: string;
    evidence: string[];
    blockers: string[];
  };
  eta: PipelineAdvisorEta;
  inefficiencies: PipelineAdvisorInefficiency[];
  summary: string;
  recommendations: string[];
}

export interface PipelineAdvisorSnapshot {
  version: 1;
  executionId: string;
  executionDataDir: string;
  stateFilePath: string;
  provider: 'claude' | 'codex';
  model: string;
  thinkingLevel: StandardThinkingLevel;
  sdkSessionId?: string;
  status:
    | 'starting'
    | 'running'
    | 'waiting'
    | 'failed'
    | 'completed'
    | 'cancelled';
  turnCount: number;
  backoffIndex: number;
  lastUpdatedAt: string;
  pipelineStartedAt?: string;
  nextUpdateAt?: string;
  finalizedCompletedAt?: string;
  reports: PipelineAdvisorReport[];
  latestReport?: PipelineAdvisorReport;
  lastError?: {
    message: string;
    at: string;
    retryable: boolean;
    consecutiveFailures: number;
  };
}

export interface PipelineAdvisorEvent {
  executionId: string;
  snapshot: PipelineAdvisorSnapshot;
  timestamp: string;
}

export interface ExecutionEvent {
  executionId: string;
  type:
    | 'execution.started'
    | 'execution.paused'
    | 'execution.updated'
    | 'execution.completed'
    | 'execution.cancelled'
    | 'execution.failed';
  state: ExecutionState;
  timestamp: string;
}

export interface StepOutputLogPosition {
  generation: number;
  offset: number;
  byteLength: number;
}

export interface StepOutputEvent {
  executionId: string;
  jobId: string;
  jobName: string;
  stepId: string;
  stepName: string;
  attempt: number;
  iteration?: number;
  recovery?: number;
  stream: 'stdout' | 'stderr';
  data: string;
  logPosition?: StepOutputLogPosition;
}

export interface SpawnedProcessSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  scriptPath?: string;
}

export interface SpawnedProcessResult {
  status: StepResult['status'];
  conclusion: StepResult['conclusion'];
  outcome: StepResult['outcome'];
  exit_code?: number;
  error?: string;
  failure_origin?: StepResult['failure_origin'];
  failure_code?: StepResult['failure_code'];
  outputs: Record<string, string>;
  dynamic_env: Record<string, string>;
  log_file: string;
}

export interface SpawnedProcessResourceOptions {
  executionId: string;
  pipelineId?: string;
  pipelineName?: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration?: number;
  childId?: string;
  label: string;
}

export interface SpawnedProcessRunOptions {
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  timeout_minutes: number;
  agentTerminalResultGraceMs?: number;
  logFile: string;
  outputFile: string;
  envFile: string;
  secretValues?: string[];
  onOutput?: (stream: StepOutputEvent['stream'], data: string) => void;
  resource?: SpawnedProcessResourceOptions;
}

export type SpawnedProcessRunner = (
  processSpec: SpawnedProcessSpec,
  options: SpawnedProcessRunOptions,
) => Promise<SpawnedProcessResult>;

export interface StepLogLocator {
  executionId: string;
  jobId: string;
  stepId: string;
  attempt?: number;
  iteration?: number;
  recovery?: number;
  logFilePath?: string;
}

export interface StepLogReadOptions {
  format?: 'lines' | 'text';
}

export interface StepLogReadResult {
  lines: string[];
  text?: string;
  byteLength?: number;
  generation?: number;
}

export interface RetryMatrixJobRequest {
  executionId: string;
  jobId: string;
  mode: 'all' | 'failed' | 'variants' | 'expansion';
  variantJobIds?: string[];
}

export interface CancelMatrixVariantRequest {
  executionId: string;
  jobId: string;
  variantJobId: string;
}

export type MatrixIpcErrorCode =
  | 'matrix/execution-not-terminal'
  | 'matrix/group-not-terminal'
  | 'matrix/not-a-matrix-job'
  | 'matrix/unknown-variant'
  | 'matrix/variant-not-retryable'
  | 'matrix/empty-variant-selection'
  | 'matrix/execution-terminal'
  | 'matrix/running-variant-unowned'
  | 'matrix/retry-in-progress';

export const PIPELINE_NOW_OWNED_MESSAGE =
  'This pipeline now has an owner. Reopen it to run under that owner.';

export const PIPELINE_NOW_OWNED_ERROR_CODE = 'pipeline_now_owned';

export const MATRIX_IPC_ERROR_CODES = [
  'matrix/execution-not-terminal',
  'matrix/group-not-terminal',
  'matrix/not-a-matrix-job',
  'matrix/unknown-variant',
  'matrix/variant-not-retryable',
  'matrix/empty-variant-selection',
  'matrix/execution-terminal',
  'matrix/running-variant-unowned',
  'matrix/retry-in-progress',
] as const satisfies readonly MatrixIpcErrorCode[];

const MATRIX_IPC_ERROR_MESSAGE_PATTERN = /\[(matrix\/[a-z-]+)\]\s*/;

export function isMatrixIpcErrorCode(
  value: unknown,
): value is MatrixIpcErrorCode {
  return (
    typeof value === 'string' &&
    MATRIX_IPC_ERROR_CODES.some((code) => code === value)
  );
}

export function encodeMatrixIpcErrorMessage(
  code: MatrixIpcErrorCode,
  message: string,
): string {
  return `[${code}] ${message}`;
}

export function decodeMatrixIpcErrorMessage(message: string): {
  code: MatrixIpcErrorCode | null;
  message: string;
} {
  const match = MATRIX_IPC_ERROR_MESSAGE_PATTERN.exec(message);
  if (!match || !isMatrixIpcErrorCode(match[1])) {
    return { code: null, message };
  }
  return {
    code: match[1],
    message: message.replace(MATRIX_IPC_ERROR_MESSAGE_PATTERN, '').trim(),
  };
}

export interface QueuedPipelineExecutionEntry {
  queueId: string;
  projectId: string;
  worktreeId: string;
  pipelineId: string;
  pipelineName: string;
  reason: 'pipeline-concurrency';
  reasonLabel: string;
  enqueuedAt: string;
  trigger_source?: PipelineTriggerSource;
}

export type PipelineQueueEvent =
  | { type: 'queued'; entry: QueuedPipelineExecutionEntry }
  | { type: 'started'; queueId: string }
  | { type: 'cancelled'; queueId: string }
  | {
      type: 'failed';
      queueId: string;
      entry: QueuedPipelineExecutionEntry;
      error: string;
    };

export type PipelineShareScope = ProtocolPipelineShareScope;
export type CanopyOrganizationSummary = ProtocolCanopyOrganizationSummary;
export type CanopyTeamSummary = ProtocolCanopyTeamSummary;
export type PipelineShareOwner = ProtocolPipelineShareOwner;
export type SharedPipelinePublicShareInfo =
  ProtocolSharedPipelinePublicShareInfo;

export type PipelineExecutionStartResult =
  | { success: true; data: ExecutionState }
  | {
      success: false;
      error: string;
      errorCode?:
        | 'shared_pipeline_changed'
        | PipelineSandboxErrorCode
        | typeof PIPELINE_NOW_OWNED_ERROR_CODE
        | 'pipeline_definition_restoring'
        | 'pipeline_definition_unconfirmed'
        | 'pipeline_definition_removed'
        | 'pipeline_definition_installing'
        | 'schedule_refused'
        | Extract<
            AutomationFailureReason,
            'workflow_limit' | 'memory_pressure' | 'service_unavailable'
          >;
    };

export interface ProjectPipelineRequest {
  id: string;
  cwd: string;
  filePath: string;
}

export interface SharedPipelineRequest {
  source: 'shared';
  remoteId: string;
}

export type StoredPipelineLookupRequest = { id: string } & (
  | {
      source: 'bundled' | 'user' | 'curated';
      includeDraftReconciliation?: never;
    }
  | {
      source?: 'bundled' | 'user' | 'curated';
      includeDraftReconciliation: true;
    }
);

export type PipelineLookupRequest =
  | string
  | ProjectPipelineRequest
  | SharedPipelineRequest
  | StoredPipelineLookupRequest;

export type PipelineCapabilitySelection =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

export interface PipelineCapabilitySummary {
  key: string;
  kind: 'skill' | 'plugin';
  required: boolean;
  collectionId: string;
  collectionName: string;
  displayName: string;
  displaySource: string;
  matchState: 'matched' | 'unmatched';
  selection?: PipelineCapabilitySelection;
}

export interface PipelineCapabilityRefsEntry {
  id: string;
  source: 'bundled' | 'user' | 'project';
  name: string;
  icon: string;
  filePath?: string;
  capabilities: PipelineCapabilitySummary[];
}

export interface ListPipelineCapabilityRefsRequest {
  cwd?: string;
}

export interface ListPipelineCapabilityRefsResponse {
  pipelines: PipelineCapabilityRefsEntry[];
}

export function createDefaultStep(): Step {
  return {};
}
export function createDefaultPipeline(): Pipeline {
  return {
    name: 'New workflow',
    version: '3.0',
    description: '',
    icon: '✨',
    on: 'dispatch',
    jobs: {},
  };
}

export type SharedPipelineTriggerType = ProtocolSharedPipelineTriggerType;
export type SharedPipelineSummary = ProtocolSharedPipelineSummary;
export type SharedPipelineDetail = ProtocolSharedPipelineDetail;

export interface ListSharedPipelinesRequest {
  limit?: number;
  cursor?: string;
  q?: string;
  triggerType?: SharedPipelineTriggerType;
  createdBy?: string;
}

export type ListSharedPipelinesResponse = ProtocolListSharedPipelinesResponse;

export interface SharedPipelineGetRequest {
  remoteId: string;
}

export type PipelineShareSource =
  | { kind: 'stored'; id: string; source?: 'user' | 'bundled' | 'curated' }
  | {
      kind: 'project';
      projectId: string;
      worktreeId: string;
      repoId?: string;
      pipelineFilePath: string;
    };

export interface SharedPipelineWriteRequest {
  sourcePipeline?: PipelineShareSource;
  sourcePipelineId?: string;
  rawPipeline: string;
  shareScope?: PipelineShareScope;
  teamId?: string;
  organizationId?: string;
  expectedContentHash?: string;
  distributionMode?: PipelineDistributionMode;
  committedPackageUploadId?: string;
  revokePublicShare?: PublicShareVersion;
}

export interface SharedPipelineSaveImpact {
  automations: Array<{
    id: string;
    name: string;
    kind: 'shared' | 'installed';
  }>;
}

export interface SharedPipelineDeleteRequest {
  remoteId: string;
}

export interface ListSharedOrganizationsRequest {
  q?: string;
  limit?: number;
}

export type ListSharedOrganizationsResponse =
  ProtocolListSharedOrganizationsResponse;

export interface ListSharedTeamsRequest {
  id?: string;
  q?: string;
  limit?: number;
}

export type ListSharedTeamsResponse = ProtocolListSharedTeamsResponse;
export type { PipelinePackageCapabilityOverlay } from '@canopy/agent-transcript/chat-state/pipeline';

export interface PipelineAgentModelConfig extends AgentModelConfig {
  agentId?: string;
  baseModel?: string;
  requestedModel?: string;
}
