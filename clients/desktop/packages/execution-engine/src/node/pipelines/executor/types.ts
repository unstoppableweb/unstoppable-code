import type { PairedDeviceProjects } from '@canopy/core-runtime/node/automation/paired-schedule';
import type { PipelineLaunchSecrets } from './launch-secrets';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';
import type { RepositoryPolicyScope } from '@canopy/execution-engine/node/lib/repository-policy';
import type {
  LedgerGlobalOwner,
  WorkerPipelineLaunchPackage,
  WorkerPipelineSurvivalAssessment,
  WorkerPipelineNativeRouteEvidence,
} from '@canopy/protocol/canopy-core';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import type { PipelineResourceParent } from './child-pipeline-resolver';
import type { ResolvedActionRuntime } from '../action-resolver';
import type {
  DisplacedClaudeLaunchRequest,
  DisplacedClaudeStepLaunch,
} from '../../lib/displaced-claude-launch';
import type { ChildPipelineAuthorization } from './child-pipeline-resolver';
import type {
  PipelineIsolatedJobPort,
  PipelineIsolatedJobVariantSource,
} from './isolated-jobs';
import type {
  CanopyEventInput,
  ExecutionEvent,
  ExecutionFailureCode,
  ExecutionState,
  PipelineAgentAuthor,
  PipelineAgentChatAddress,
  PipelineChatSendRecord,
  PipelineExecutionInitiator,
  PipelineRunTarget,
  PipelineExecutionScope,
  PipelinePluginCollection,
  NormalizedStep,
  NormalizedPipeline,
  Pipeline,
  PipelineModelAliasPreference,
  PipelinePluginCollectionPreference,
  PipelinePreferenceLocator,
  PipelineScalar,
  PipelinePauseResponse,
  PipelineTriggerType,
  PipelineTriggerSource,
  ResolvedPipelineExecutionTarget,
  ResolvedPipelinePluginCollectionSnapshot,
  SharedPipelineExecutionSource,
  CuratedPipelineExecutionSource,
  PipelinePackageCapabilityOverlay,
  PipelinePackageManifestV1,
  SpawnedProcessRunner,
  StepOutputEvent,
} from '@canopy/execution-engine/types/pipeline';
import type {
  AgentAuditLinkTarget,
  UsageInitiationSource,
} from '@canopy/execution-engine/types/observability';
import type {
  AgentModelConfig,
  ChatTabPluginSelections,
  AppAdvisorInlineWatcherSetup,
  AppAdvisorWatcherDestination,
  CreateTrackedPlanRequest,
  ResourceGroupId,
  ResourceMetadata,
  ResourceProcessKind,
  UpdateTrackedPlanRequest,
} from '@canopy/execution-engine/execution-types';
import type { ApprovalMode } from '@canopy/execution-engine/types/approvals';
import type { ChatModel } from '@canopy/execution-engine/types/chat-models';
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type {
  ModelHarness,
  ModelHarnessInvocation,
} from '@canopy/execution-engine/types/model-harnesses';
import type { PipelineShareInstallPin } from '@canopy/protocol/pipelines';
import type {
  MoveToGroupInputs,
  PipelineHostActionId,
  PipelineHostFailureReason,
} from '@canopy/execution-engine/pipelines/host-actions';
import type { CreateWorktreeInputs } from '@canopy/execution-engine/pipelines/host-create-worktree';
import type {
  CreateBotEntryInputs,
  CreateProjectEntryInputs,
} from '@canopy/execution-engine/pipelines/host-create-entry';
import type { ResolvedSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import type { WaitForAgentReplyInputs } from '@canopy/execution-engine/pipelines/host-wait-for-agent-reply';
import type { PublishReviewRequestInputs } from '@canopy/execution-engine/pipelines/host-publish-review';
import type { BrowserActionsInputs } from '@canopy/execution-engine/pipelines/host-browser-actions';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import type { AgentActionFailureMetadata } from '@canopy/execution-engine/agent-failures';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { PermissionPreset } from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { JsonValue } from '../../codex-runtime/generated/serde_json/JsonValue';
import type { ClaudeModAdmissionInput } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { StandaloneMcpValuesReader } from '@canopy/execution-engine/node/plugins/standalone-mcp-values';

export type ClaudeModAdmissionContext = Omit<
  ClaudeModAdmissionInput,
  'selectedPlugins'
>;
export type {
  AgentRecoveryAttempt,
  AgentRecoveryCheckpoint,
  CanopyEventData,
  CanopyEventInput,
  CanopyReplayEventData,
  ExecutionEvent,
  ExecutionRerunContext,
  ExecutionState,
  ExecutionSummary,
  IterationSnapshot,
  JobResult,
  NormalizedJob,
  NormalizedPipeline,
  NormalizedStep,
  PauseInputField,
  PauseInputRequest,
  PipelinePauseCheckpoint,
  PipelinePauseResponse,
  PipelineHookTriggerSource,
  PipelineStatusReason,
  PipelineStatusReasonCode,
  PipelineStatusReasonKind,
  PipelineStatusReasonSummary,
  PipelineQueueEvent,
  PipelineTriggerSource,
  PlanReadyEventData,
  PlanReadyEventInput,
  PlanReadyReplayData,
  QueuedPipelineExecutionEntry,
  ReportOutputs,
  RetryAttempt,
  ResumeExecutionSelection,
  SharedPipelineExecutionSource,
  CuratedPipelineExecutionSource,
  SpawnedProcessResourceOptions,
  SpawnedProcessResult,
  SpawnedProcessRunOptions,
  SpawnedProcessRunner,
  SpawnedProcessSpec,
  StepConclusion,
  StepLogLocator,
  StepLogReadOptions,
  StepLogReadResult,
  StepOutputEvent,
  StepOutputLogPosition,
  StepResult,
  TaskReadyEventData,
  TaskReadyEventInput,
  TaskReadyReplayData,
} from '@canopy/execution-engine/types/pipeline';

export interface ExecutionLifecycleHooks {
  onExecutionStart?(state: ExecutionState): void;
  onExecutionSettled?(state: ExecutionState): void;
}

export type PipelineEngineErrorSite =
  | 'execution'
  | 'step_runner'
  | 'job_expansion'
  | 'process_host'
  | 'host_action'
  | 'child_pipeline'
  | 'plan_persist'
  | 'post_step_hook'
  | 'ledger_attempt'
  | 'launch_secrets';

export interface PipelineModelPolicyScope {
  projectId?: string;
  worktreeId?: string;
  executionContext?: string;
}

export interface StepPostProcessContext {
  step: NormalizedStep;
  outputs: Record<string, string>;
  notifications?: PipelineStepNotification[];
  projectId?: string;
  worktreeId?: string;
  executionId?: string;
  jobId?: string;
  attempt?: number;
  iteration?: number;
  depth?: number;
}

export interface PipelineStepNotification {
  title: string;
  body: string;
}

export interface ExecutionPlanPersistenceHooks {
  createTrackedPlan(request: CreateTrackedPlanRequest): Promise<{ id: string }>;
  updateTrackedPlan(request: UpdateTrackedPlanRequest): Promise<unknown>;
}

export interface ExecutionRunPlanPersistence {
  createPlan(request: {
    content: string;
    starting?: true;
  }): Promise<{ id: string } | null>;
  updatePlan(request: {
    planId: string;
    content?: string;
    approve: boolean;
    starting?: true;
  }): Promise<void>;
}

export interface PipelinePluginCollectionResolution {
  snapshots: Record<string, ResolvedPipelinePluginCollectionSnapshot>;
}

export interface ClaudeCompatibleInvocation {
  providerType: 'claude' | 'ollama';
  sdkModel?: string;
  envOverride?: Record<string, string>;
}

export interface PipelineAiCreditsRoutingContext {
  checkpointProxyQuota?: boolean;
  signal?: AbortSignal;
  requiredAccountProxyConnectionId?: string;
  workspaceId?: string;
  worktreeId?: string;
  allowNoNativeAuthFallback?: boolean;
  routeSessionId?: string;
  executionContext?: string;
}

export interface PipelineAiCreditsRoutingOverride {
  provider: 'claude' | 'codex';
  model: string;
  env: Record<string, string>;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  codexConfig?: CodexConfig;
}

export interface PipelineAgentModelAliasResolution {
  agentId: string;
  name: string;
  base: string;
  instructions?: string;
  pluginSelections?: ChatTabPluginSelections;
}

export interface ClaudeCompatibleInvocationOptions {
  providerType?: 'claude' | 'ollama';
  ensureRunningReason?:
    | 'chat'
    | 'helper'
    | 'pipeline'
    | 'settings-refresh'
    | 'pull';
  assertInstalled?: boolean;
}

export interface ModelHarnessInvocationOptions {
  checkpointProxyQuota?: boolean;
  signal?: AbortSignal;
  requiredAccountProxyConnectionId?: string;
  harness?: ModelHarness;
  routeSessionId?: string;
  workspaceId?: string;
  worktreeId?: string;
  allowNoNativeAuthFallback?: boolean;
  executionContext?: string;
}

export interface PipelineAgentStepRequest {
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly iteration: number;
  readonly model: string;
  readonly cwd: string;
  readonly planMode: boolean;
  readonly structuredOutput: boolean;
  readonly signal: AbortSignal;
}

export type PipelineAgentStep =
  | { readonly kind: 'refused'; readonly reason: string }
  | {
      readonly kind: 'opened';
      readonly accountType?: 'subscription';
      readonly approvals: { readonly url: string; readonly token: string };
      readonly stopped: AbortSignal;
      close(cancelled: boolean): Promise<string | null>;
    };

export interface ExecutionRuntime {
  readonly withoutApp?: true;
  readonly openAgentStep?: (
    request: PipelineAgentStepRequest,
  ) => Promise<PipelineAgentStep>;
  readonly admitLocalSandboxWrite?: () => void;
  readonly nativeModelPlan?: readonly Readonly<
    WorkerPipelineNativeRouteEvidence['routes'][number]
  >[];
  resolvePipelineContextResource?: (
    parent: PipelineResourceParent,
    executionContext?: string,
  ) => Promise<ResourceContextInput['resource'] | undefined>;
  resolvePipelineResource?: (
    reference: string,
    parent?: ResourceContextInput['resource'],
    file?: { cwd: string; filePath: string },
    target?: ResolvePipelineTargetResult,
    executionContext?: string,
  ) => Promise<ResolvedChildPipeline | undefined>;
  executionsDir: string;
  tempRootDir: string;
  bundledActionsDir: string;
  getProjectActionsDir(repoPath: string): string;
  getProjectActionsDirCandidates?(repoPath: string): string[];
  getProjectPipelinesDir(repoPath: string): string;
  getProjectPipelinesDirCandidates?(repoPath: string): string[];
  resourceMonitor?: ExecutionResourceMonitor;
  spawnedProcessRunner?: SpawnedProcessRunner;
  processEnvironment?: Readonly<Record<string, string>>;
  nodeProcess?: {
    readonly command: string;
    readonly env?: Readonly<Record<string, string>>;
  };
  tsxCli?: string;
  resolveNodeRuntime?: () =>
    | Pick<ExecutionRuntime, 'nodeProcess' | 'tsxCli'>
    | Promise<Pick<ExecutionRuntime, 'nodeProcess' | 'tsxCli'>>;
  lifecycle?: ExecutionLifecycleHooks;
  reportEngineError?: (
    error: unknown,
    context: {
      readonly site: PipelineEngineErrorSite;
      readonly code: ExecutionFailureCode;
    },
  ) => void;
  onStepPostProcess?: (ctx: StepPostProcessContext) => void | Promise<void>;
  planPersistence?: ExecutionPlanPersistenceHooks;
  runPlanPersistence?: ExecutionRunPlanPersistence;
  readPlanFile?: (filePath: string) => Promise<Buffer>;
  resolvePipelinePluginCollections?: (
    collections: readonly PipelinePluginCollection[] | undefined,
    preferences: Record<string, PipelinePluginCollectionPreference>,
    context?: { readonly executionId: string },
  ) => Promise<PipelinePluginCollectionResolution>;
  resolveClaudeModAdmissionContext?: (request: {
    cwd: string;
    settingSources: readonly SettingSource[];
    claudeConfigDir?: string;
    home?: string;
    sessionId?: string;
  }) => Promise<ClaudeModAdmissionContext | undefined>;
  admitDisplacedClaudeLaunch?: (
    request: DisplacedClaudeLaunchRequest,
  ) => Promise<DisplacedClaudeStepLaunch>;
  readAgentEnvironmentSecretValues?: (request: {
    readonly projectId?: string;
  }) => Promise<readonly string[]>;
  resolveOwnerGatewayModel?: (
    modelId: string,
    scope?: PipelineModelPolicyScope,
  ) => Promise<string>;
  resolvePipelineAgentModelAlias?: (
    agentId: string,
    scope?: PipelineModelPolicyScope,
  ) => Promise<PipelineAgentModelAliasResolution | null>;
  isModelBlockedByOrgPolicy: (
    modelId: string,
    scope: PipelineModelPolicyScope,
  ) => Promise<boolean>;
  checkNativeModelGatewayRoute?: (
    modelId: string,
    scope: PipelineModelPolicyScope,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  isOrgModelPolicyActive: (scope: PipelineModelPolicyScope) => Promise<boolean>;
  recordModelPolicyRefusal?: (context: {
    executionId: string;
    jobId: string;
    stepId: string;
    projectId?: string;
    worktreeId?: string;
    modelId: string;
  }) => void;
  resolveClaudeCompatibleInvocation?: (
    model: ChatModel | undefined,
    options?: ClaudeCompatibleInvocationOptions,
  ) => Promise<ClaudeCompatibleInvocation>;
  resolveModelHarnessInvocation?: (
    model: ChatModel | undefined,
    options?: ModelHarnessInvocationOptions,
  ) => Promise<ModelHarnessInvocation>;
  resolveAiCreditsRouting?: (
    model: string | undefined,
    provider: 'claude' | 'codex',
    context?: PipelineAiCreditsRoutingContext,
  ) => Promise<PipelineAiCreditsRoutingOverride | null>;
  releaseAiCreditsRouting?: (routeSessionId: string) => void | Promise<void>;
  agentPromptWorker?: AgentPromptWorkerRunner;
  readStandaloneMcpValues?: StandaloneMcpValuesReader;
  codexPromptRunner?: CodexPromptRunner;
  cursorPromptRunner?: CursorPromptRunner;
  copilotPromptRunner?: CopilotPromptRunner;
  opencodePromptRunner?: OpenCodePromptRunner;
  antigravityPromptRunner?: AntigravityPromptRunner;
  resolvePipelineTarget?: (
    request: ResolvePipelineTargetRequest,
  ) => Promise<ResolvePipelineTargetResult>;
  pipelineLedger?: PipelineLedgerPort;
  pipelineHostActions?: PipelineHostActions;
  pipelineBotModeSteps?: PipelineBotModeStepPort;
  admitStep?: (request: PipelineStepAdmissionRequest) => string | null;
  pipelineOwnership?: PipelineOwnershipPort;
  pairedDeviceProjects?: PairedDeviceProjects;
  admitChildPipeline?: (
    request: ChildPipelineAdmissionRequest,
  ) => ChildPipelineAdmission | Promise<ChildPipelineAdmission>;
  assertChildPipelineStart?: (
    pipelineId: string,
    preferenceLocator?: PipelinePreferenceLocator,
  ) => Promise<void>;
  assertChildPipelineStartNow?: (
    pipelineId: string,
    preferenceLocator?: PipelinePreferenceLocator,
  ) => void;
  isolatedJobs?: PipelineIsolatedJobPort;
  isolatedVariant?: PipelineIsolatedJobVariantSource;
  delegateChildPipeline?: (
    request: DelegatedChildPipelineRequest,
  ) => Promise<PipelineHostActionResult>;
}

export interface PipelineStepAdmissionRequest {
  readonly executionId: string;
  readonly step: NormalizedStep;
  readonly action: ResolvedActionRuntime | null;
  readonly nested: boolean;
  readonly packageOverlay?: PipelinePackageCapabilityOverlay;
}

export interface ChildPipelineAdmission {
  readonly pipeline?: Pipeline;
  readonly env?: Readonly<Record<string, string>>;
}

export interface DelegatedChildPipelineRequest {
  readonly childExecutionId: string;
  readonly pipelineId: string;
  readonly document: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly target:
    | {
        readonly scope: 'worktree';
        readonly workspaceId: string;
        readonly worktreeId: string;
      }
    | { readonly scope: 'directory'; readonly path: string }
    | { readonly scope: 'global' };
  readonly caller: PipelineHostActionCaller;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly artifactsDir: string;
}

export type ChildPipelineAdmissionRequest = ChildPipelineAdmissionStep &
  (
    | {
        readonly kind: 'start';
        readonly pipelineId: string;
        readonly pipeline: Pipeline;
        readonly inputs: Readonly<Record<string, string>>;
        readonly repoPath?: string;
        readonly packageOverlay?: PipelinePackageCapabilityOverlay;
      }
    | {
        readonly kind: 'resume';
        readonly pipelineId: string;
        readonly pipeline: Pick<
          Pipeline,
          'jobs' | 'defaults' | 'model_aliases' | 'plugin_collections'
        >;
        readonly inputs: Readonly<Record<string, unknown>>;
        readonly repoPath?: string;
        readonly packageOverlay?: PipelinePackageCapabilityOverlay;
      }
  );

export type ChildPipelinePlace = Readonly<
  Pick<
    ResolvePipelineTargetResult,
    'scope' | 'cwd' | 'repoPath' | 'projectId' | 'worktreeId'
  >
>;

export interface ChildPipelineAdmissionStep {
  readonly depth: number;
  readonly place?: ChildPipelinePlace;
  readonly resumesElsewhere?: true;
  readonly preferenceLocator?: PipelinePreferenceLocator;
  readonly childExecutionId: string;
  readonly step: Pick<
    PipelineHostActionCaller,
    'executionId' | 'jobId' | 'stepId' | 'attempt' | 'iteration'
  >;
  readonly signal?: AbortSignal;
}

export interface PipelineOwnershipWorktreeTarget {
  scope: 'worktree';
  workspace_id: string;
  worktree_id: string;
}

export interface PipelineOwnershipPort {
  authorizeTarget(args: {
    executionContext: string | undefined;
    initiator?: PipelineExecutionInitiator | undefined;
    target: PipelineOwnershipWorktreeTarget | ResolvedPipelineExecutionTarget;
  }): Promise<void>;
  readAgentAuthor(
    locator: PipelinePreferenceLocator,
  ): PipelineAgentAuthor | undefined;
}

export type PipelineLedgerTarget =
  | { kind: 'task'; projectId: string; worktreeId: string }
  | { kind: 'global'; owner: LedgerGlobalOwner };

export interface PipelineLaunchSecretsView {
  readonly values: ReadonlySet<string>;
  readonly unread: boolean;
}

export interface PipelineLedgerAttemptRequest {
  executionId: string;
  pipelineId?: string;
  pipelineName?: string;
  target: PipelineLedgerTarget;
  projectId?: string;
  worktreeId?: string;
  physicalJobId: string;
  logicalJobId: string;
  jobName: string;
  stepId: string;
  stepName: string;
  attempt: number;
  iteration: number;
  resumedAgentSessionId?: string;
  predecessorAgentSessionId?: string;
  checkpointId?: string;
  harness: 'claude' | 'codex' | 'opencode';
  model?: string;
  thinkingEffort?: string;
  permissionPreset: PermissionPreset;
  secretValues: readonly string[];
  launchSecrets: PipelineLaunchSecretsView;
}

export type PipelineLedgerAttemptOutcome =
  | { kind: 'settled' }
  | { kind: 'paused'; checkpointId: string; pausedAt: string };

export interface PipelineLedgerSubprocessTools {
  readonly mcpServers: Record<string, JsonValue>;
  readonly allowedTools: readonly string[];
  readonly secretValues: readonly string[];
}

export interface PipelineLedgerAttempt {
  readonly attemptKey: string;
  readonly agentSessionId: string;
  readonly instructions: string;
  openSubprocessTools(cwd: string): Promise<PipelineLedgerSubprocessTools>;
  close(outcome: PipelineLedgerAttemptOutcome): void;
}

export interface PipelineLedgerPort {
  openAttempt(
    request: PipelineLedgerAttemptRequest,
  ): Promise<PipelineLedgerAttempt | null>;
  noteResuming(
    executionId: string,
    checkpointIds: readonly string[],
  ): Promise<void>;
}

export interface PipelineHostActionCaller {
  executionId: string;
  pipelineId?: string;
  pipelineName?: string;
  jobId: string;
  stepId: string;
  attempt: number;
  iteration: number;
  childId?: string;
  idempotencyKey: string;
  executionContext?: string;
  initiationSource?: UsageInitiationSource;
  agentOrigin?: PipelineAgentChatAddress;
  botModeOrigins?: StoredBotModeOrigins;
  initiator?: PipelineExecutionInitiator;
}

export type PipelineHostActionRequest =
  | { action: 'move-to-group'; inputs: MoveToGroupInputs }
  | { action: 'create-worktree'; inputs: CreateWorktreeInputs }
  | { action: 'create-project-entry'; inputs: CreateProjectEntryInputs }
  | { action: 'create-bot-entry'; inputs: CreateBotEntryInputs }
  | { action: 'send-agent-message'; inputs: ResolvedSendAgentMessageInputs }
  | { action: 'wait-for-agent-reply'; inputs: WaitForAgentReplyInputs }
  | { action: 'github-publish-review'; inputs: PublishReviewRequestInputs }
  | { action: 'browser-actions'; inputs: BrowserActionsInputs };

export type PipelineHostActionResult =
  | {
      status: 'success';
      outputs: Record<string, string>;
      chatSend?: PipelineChatSendRecord;
    }
  | {
      status: 'failure';
      failureReason: PipelineHostFailureReason;
      error: string;
      outputs: Record<string, string>;
      chatSend?: PipelineChatSendRecord;
      creditsRefusal?: {
        billingOwner: string;
        signInProvider?: 'claude' | 'codex' | 'either';
      };
    };

export type PipelineHostRunResult =
  | PipelineHostActionResult
  | {
      status: 'paused';
      pauseId: string;
      message: string;
      outputs: Record<string, string>;
    };

export interface PipelineHostActionControls {
  deadlineAt: number;
  artifactsDir: string;
  registerCancellationDrain?(drain: Promise<void>): void;
  registerTimeoutFinalizer(
    finalize: () => Promise<PipelineHostActionResult | undefined>,
  ): void;
}

export interface PipelineHostActionSupport {
  readonly hostName: string;
  readonly actions: ReadonlySet<PipelineHostActionId>;
}

export interface PipelineHostActions {
  readonly support?: PipelineHostActionSupport;
  run(
    request: PipelineHostActionRequest,
    caller: PipelineHostActionCaller,
    signal: AbortSignal,
    controls?: PipelineHostActionControls,
  ): Promise<PipelineHostRunResult>;
}

export interface ResolvePipelineTargetRequest {
  parent: {
    cwd: string;
    scope: PipelineExecutionScope;
    target?: ResolvedPipelineExecutionTarget;
    projectId?: string;
    worktreeId?: string;
    repoPath?: string;
  };
  requested: PipelineRunTarget;
}

export interface ResolvePipelineTargetResult {
  cwd: string;
  scope: PipelineExecutionScope;
  target: ResolvedPipelineExecutionTarget;
  projectId?: string;
  worktreeId?: string;
  repoPath?: string;
}

export interface AgentPromptWorkerPermission {
  permissionMode?: 'plan' | 'bypassPermissions';
  allowDangerouslySkipPermissions?: boolean;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface AgentPromptWorkerRequest {
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  schema?: Record<string, unknown>;
  resumeSessionId?: string;
  model?: ChatModel;
  thinkingLevel?: StandardThinkingLevel;
  permission?: AgentPromptWorkerPermission;
  approvalMode?: ApprovalMode;
  settingSources?: SettingSource[];
  maxTurns?: number;
  mcpServers?: Record<string, unknown>;
  claudeEnvOverride?: Record<string, string>;
  ledgerAttemptKey?: string;
  aiCreditsRouteSessionId?: string;
  projectId?: string;
  worktreeId?: string;
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  childId?: string;
  stepLabel: string;
  signal?: AbortSignal;
  linkTarget?: AgentAuditLinkTarget;
  onWorkerStarted?: (workerId: string) => void | Promise<void>;
  onWorkerQueued?: (workerId: string) => void | Promise<void>;
}

export type AgentPromptWorkerResult =
  | {
      status: 'success';
      workerId: string;
      sessionId: string;
      rawText: string;
      structured?: unknown;
      transcript: string;
      proposedPlan?: string;
      projectedMessages?: PersistedChatMessage[];
    }
  | {
      status: 'failure' | 'cancelled';
      workerId?: string;
      transcript: string;
      projectedMessages?: PersistedChatMessage[];
      failure: AgentActionFailureMetadata;
    };

export interface AgentPromptWorkerRunner {
  runAgentPrompt(
    request: AgentPromptWorkerRequest,
  ): Promise<AgentPromptWorkerResult>;
}

export interface CodexPromptRunnerRequest {
  cwd: string;
  prompt: string;
  environment: Record<string, string>;
  systemPrompt?: string;
  schema?: Record<string, JsonValue>;
  resumeSessionId?: string;
  model?: ChatModel;
  harnessInvocation?: ModelHarnessInvocation;
  thinkingLevel?: StandardThinkingLevel;
  fastMode: boolean;
  totalTimeoutMs: number;
  permissionPreset: PermissionPreset;
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: PipelinePackageCapabilityOverlay;
  projectId?: string;
  worktreeId?: string;
  allowNoNativeAuthFallback?: boolean;
  ledgerAttemptKey?: string;
  executionContext?: string;
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  childId?: string;
  stepLabel: string;
  signal?: AbortSignal;
  linkTarget?: AgentAuditLinkTarget;
  onTranscriptLine?: (line: string) => void;
}

export type CodexPromptRunnerResult =
  | {
      status: 'success';
      sessionId: string;
      rawText: string;
      structured?: unknown;
      transcript: string;
      proposedPlan?: string;
      usage: HelperUsage;
      aiCreditsRouted?: boolean;
      modelGatewayRouted?: boolean;
    }
  | {
      status: 'failure' | 'cancelled';
      transcript: string;
      failure: AgentActionFailureMetadata;
      aiCreditsRouted?: boolean;
      modelGatewayRouted?: boolean;
    };

export interface CodexPromptRunner {
  runCodexPrompt(
    request: CodexPromptRunnerRequest,
  ): Promise<CodexPromptRunnerResult>;
}

export interface CursorPromptRunnerRequest {
  cwd: string;
  repositoryPolicyScope?: RepositoryPolicyScope;
  prompt: string;
  environment: Record<string, string>;
  systemPrompt?: string;
  schema?: Record<string, JsonValue>;
  resumeSessionId?: string;
  model: ChatModel;
  totalTimeoutMs: number;
  budgetStartedAt?: number;
  permissionPreset: PermissionPreset;
  pluginSelections?: ChatTabPluginSelections;
  packageOverlay?: PipelinePackageCapabilityOverlay;
  projectId?: string;
  executionsDir: string;
  executionId: string;
  jobId: string;
  stepId: string;
  attempt: number;
  childId?: string;
  signal?: AbortSignal;
  secretValues?: readonly string[];
  secretEnv?: Readonly<Record<string, string>>;
  onTranscriptLine?: (line: string) => void;
}

export type CursorPromptRunnerResult = CodexPromptRunnerResult;

export interface CursorPromptRunner {
  runCursorPrompt(
    request: CursorPromptRunnerRequest,
  ): Promise<CursorPromptRunnerResult>;
}

export interface CopilotPromptRunnerRequest extends CursorPromptRunnerRequest {
  thinkingLevel?: StandardThinkingLevel;
}
export type CopilotPromptRunnerResult = CodexPromptRunnerResult;
export interface CopilotPromptRunner {
  runCopilotPrompt(
    request: CopilotPromptRunnerRequest,
  ): Promise<CopilotPromptRunnerResult>;
}

export interface OpenCodePromptRunnerRequest extends CursorPromptRunnerRequest {
  thinkingLevel?: StandardThinkingLevel;
  worktreeId?: string;
  executionContext?: string;
  ledgerAttemptKey?: string;
}
export type OpenCodePromptRunnerResult = CodexPromptRunnerResult;
export interface OpenCodePromptRunner {
  runOpenCodePrompt(
    request: OpenCodePromptRunnerRequest,
  ): Promise<OpenCodePromptRunnerResult>;
}

export interface ExecutionResourceRegistration {
  id: string;
  groupId: ResourceGroupId;
  kind: ResourceProcessKind;
  label: string;
  pid?: number;
  processGroupId?: number;
  startedAt?: string;
  metadata?: ResourceMetadata;
}

export interface ExecutionResourceRegistrationHandle {
  update(update: Partial<ExecutionResourceRegistration>): void;
  unregister(): void;
}

export interface ExecutionMemoryReading {
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly sampledAt: number;
  readonly chatReserveBytes?: number;
}

export interface ExecutionResourceMonitor {
  registerProcess(
    registration: ExecutionResourceRegistration,
  ): ExecutionResourceRegistrationHandle;
  registerWorkItem(
    registration: ExecutionResourceRegistration,
  ): ExecutionResourceRegistrationHandle;
  readMemory?(): Promise<ExecutionMemoryReading | undefined>;
}

export interface ExecutionOptions {
  survivalAssessment?: WorkerPipelineSurvivalAssessment;
  cwd: string;
  pipelineId: string;
  scope?: PipelineExecutionScope;
  target?: ResolvedPipelineExecutionTarget;
  executionCheckoutRoot?: string | null;
  globalWorkspaceDir?: string;
  env?: Record<string, string>;
  secretEnv?: Record<string, string>;
  launchSecrets?: PipelineLaunchSecrets;
  inputs?: Record<string, string>;
  inputAnswers?: Record<string, PipelineScalar>;
  pauseResponses?: PipelinePauseResponse[];
  statusReasonIds?: string[];
  pipelineFileDir?: string;
  assetPaths?: Record<string, string>;
  pipelineDataDir?: string;
  assetsDir?: string;
  pipelineSource?: { cwd: string; filePath: string };
  definitionWorktreeId?: string;
  inlinePipelineResource?: ResourceContextInput['resource'];
  repoPath?: string;
  runtime: ExecutionRuntime;
  executionId?: string;
  createOnly?: boolean;
  depth?: number;
  eventName?: PipelineTriggerType;
  eventData?: CanopyEventInput;
  modelConfig?: AgentModelConfig;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  portalCommandId?: string;
  claimRevision?: string;
  planId?: string;
  beforeStart?: (state: ExecutionState) => void | Promise<void>;
  admitStart?: () => void;
  onEvent?: (event: ExecutionEvent) => void;
  onStepOutput?: (event: StepOutputEvent) => void;
  parentExecutionId?: string;
  parentStepId?: string;
  parentAttempt?: number;
  parentIteration?: number;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  pluginCollectionPreferences?: Record<
    string,
    PipelinePluginCollectionPreference
  >;
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  sharedPipeline?: {
    serverId: string;
    remoteId: string;
    installPin?: PipelineShareInstallPin;
  };
  sharedPipelineSource?: SharedPipelineExecutionSource;
  curatedPipelineSource?: CuratedPipelineExecutionSource;
  pipelineOverride?: Pipeline;
  triggerSource?: PipelineTriggerSource;
  executionContext?: string;
  childPipelineAuthorizations?: readonly ChildPipelineAuthorization[];
  allowUnverifiedForegroundChildren?: boolean;
  initiationSource?: UsageInitiationSource;
  initiator?: PipelineExecutionInitiator;
  agentOrigin?: PipelineAgentChatAddress;
  botModeOrigins?: StoredBotModeOrigins;
  agentTerminalMode?: boolean;
  claudeWorkerStrictMcp?: boolean;
  pipelinePackage?: {
    digest: string;
    rawPipeline: string;
    manifest: PipelinePackageManifestV1;
    cachedPackagePath: string;
    source: WorkerPipelineLaunchPackage['source'];
  };
  pipelinePackageOverlay?: PipelinePackageCapabilityOverlay;
  appAdvisorPipelineWatchers?: Array<{
    destination: AppAdvisorWatcherDestination;
    watcher: AppAdvisorInlineWatcherSetup;
  }>;
}

export type ExecutePipelineRequestOptions = Pick<
  ExecutionOptions,
  | 'pipelineId'
  | 'scope'
  | 'target'
  | 'env'
  | 'inputs'
  | 'repoPath'
  | 'eventName'
  | 'eventData'
  | 'modelConfig'
  | 'projectId'
  | 'worktreeId'
  | 'chatId'
  | 'planId'
  | 'pipelinePreferenceLocator'
  | 'pluginCollectionPreferences'
  | 'modelAliasPreferences'
  | 'sharedPipeline'
  | 'triggerSource'
  | 'initiationSource'
  | 'initiator'
  | 'agentOrigin'
  | 'executionContext'
  | 'childPipelineAuthorizations'
  | 'agentTerminalMode'
  | 'claudeWorkerStrictMcp'
  | 'appAdvisorPipelineWatchers'
> & {
  cwd?: string;
  requestedOwner?: string;
  pipelineFilePath?: string;
  expectedRevision?: string;
  requireSentDefinition?: boolean;
  definitionWorktreeId?: string;
};

export interface ResolvedChildPipeline {
  pipeline: Pipeline;
  pipelineId: string;
  pipelineFileDir?: string;
  preferenceLocator?: PipelinePreferenceLocator;
}

export interface ExecutionHandle {
  id: string;
  invalidateSurvival?(
    blocker: WorkerPipelineSurvivalAssessment['blockers'][number],
  ): Promise<void>;
  cancel(): Promise<ExecutionState>;
  pauseForShutdown?(): Promise<ExecutionState>;
  pauseForAuthentication?(attemptId: string): Promise<ExecutionState>;
  pauseForOwnerLoss?(): Promise<ExecutionState>;
  pauseForCoreLoss?(): Promise<ExecutionState>;
  pauseForRollover?(options: {
    readonly drainMs: number;
    readonly onCheckpoint?: () => void;
  }): Promise<ExecutionState>;
  getState(): ExecutionState;
  addObservers?(observers: {
    onEvent?: ExecutionOptions['onEvent'];
    onStepOutput?: ExecutionOptions['onStepOutput'];
  }): () => void;
  resumePaused?(
    statusReasonIds: readonly string[],
    pauseResponses?: readonly PipelinePauseResponse[],
    initiationSource?: UsageInitiationSource,
    portalCommandId?: string,
    authorization?: Pick<
      ExecutionOptions,
      | 'executionContext'
      | 'childPipelineAuthorizations'
      | 'secretEnv'
      | 'admitStart'
    >,
  ): Promise<ExecutionState>;
  cancelMatrixVariant?(
    jobId: string,
    variantJobId: string,
  ): Promise<ExecutionState>;
  waitForCompletion(): Promise<ExecutionState>;
}

export type PipelineLike = Pipeline | NormalizedPipeline;

export interface AntigravityPromptRunnerRequest extends CursorPromptRunnerRequest {
  thinkingLevel?: StandardThinkingLevel;
}
export type AntigravityPromptRunnerResult = CodexPromptRunnerResult;
export interface AntigravityPromptRunner {
  runAntigravityPrompt(
    request: AntigravityPromptRunnerRequest,
  ): Promise<AntigravityPromptRunnerResult>;
  preflight?(signal?: AbortSignal): Promise<void>;
}

export interface PipelineBotModeStepRequest {
  readonly executionId: string;
  readonly jobId: string;
  readonly stepId: string;
  readonly step: WorkerPipelineBotModeStep;
  readonly origins: StoredBotModeOrigins;
  readonly executionContext?: string;
}

export type PipelineBotModeStepAdmission =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly message: string;
      readonly block?: BotModeStepBlock;
    };

export interface PipelineBotModeStepPort {
  admit(
    request: PipelineBotModeStepRequest,
    signal: AbortSignal,
  ): Promise<PipelineBotModeStepAdmission>;
}
