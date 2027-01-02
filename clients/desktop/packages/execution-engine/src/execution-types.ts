import type { ConfiguredModelBillingMetadata } from './model-catalog';
import type { BrowserLoadStatus } from './types/browser';
import type { UsageInitiationSource } from './types/observability';
import type { ThinkingLevel } from './types/thinking';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';
import type {
  GatewayModelConfig,
  GatewayModelEntry,
} from '@canopy/protocol/llm-gateway';
import type { AutoResumeReason } from '@canopy/protocol/remote-control/shell';
import type {
  CommandShellDefinition,
  ScriptDevServerPattern,
  ScriptLifecyclePhase,
} from '@canopy/protocol/scripts';
import type {
  UsageLimitedChatTarget,
  TrackedPlanSource,
  TrackedPlanReviewStatus,
} from '@canopy/agent-transcript/chat-state/execution-types';
export type {
  UsageLimitedChatTarget,
  TrackedPlanSource,
  TrackedPlanReviewStatus,
} from '@canopy/agent-transcript/chat-state/execution-types';
import type { AppAdvisorPipelineTerminalStatus } from '@canopy/protocol/app-advisor-watchers/watchers';

export type {
  AppAdvisorPipelineTerminalStatus,
  AppAdvisorWatcherDestination,
} from '@canopy/protocol/app-advisor-watchers/watchers';
export { normalizeAgentModelConfig } from '@canopy/protocol/agent-model-config';
export type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
export type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
  SelectionMcpServerRef,
  SelectionPluginRef,
  SelectionSkillRef,
} from '@canopy/protocol/plugins/selections';
export {
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  USAGE_DATA_KEYS,
} from '@canopy/protocol/usage-data';
export type {
  OrgProhibitableUsageDataKey,
  UsageDataKey,
  UsageDataPolicySnapshot,
  UsageDataPreferences,
  UsageDataProhibitionSource,
} from '@canopy/protocol/usage-data';

export type {
  WorkspaceOwnerBinding,
  WorkspaceOwnershipTransfer,
} from '@canopy/core-runtime/node/workspace/workspace-config-types';

export { DEFAULT_CODEX_APP_SERVER_IDLE_TIMEOUT_MINUTES } from '@canopy/protocol/preferences';

export type AccountChangeResumeReason = Exclude<
  AutoResumeReason,
  'auth_recovery'
>;

export interface UsageLimitedChatItem extends UsageLimitedChatTarget {
  accountProxyConnectionId?: string;
  provider: AgentProviderType;
  chatTitle: string;
  detectedAt: number;
  resetsAt?: number;
  resumeReason?: AccountChangeResumeReason;
  authenticationAttemptId?: string;
  worktreeName: string;
  resumePromptKind?: 'continue' | 'resend_user_message';
  resumesAutomaticMessage?: true;
  lastStep?: {
    toolName: string;
    detail?: string;
    finished?: boolean;
  };
}

export interface ClaudeThinkingSdkOptions {
  thinking: { type: 'disabled' } | { type: 'adaptive'; display: 'summarized' };
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  settings?: { ultracode?: boolean };
  extraArgs?: Record<string, string | null>;
}

export function buildClaudeThinkingOptions(
  level: ThinkingLevel,
): ClaudeThinkingSdkOptions {
  if (level === 'off') {
    return { thinking: { type: 'disabled' } };
  }
  if (level === 'ultra') {
    return {
      thinking: { type: 'adaptive', display: 'summarized' },
      effort: 'xhigh',
      settings: { ultracode: true },
    };
  }
  return {
    thinking: { type: 'adaptive', display: 'summarized' },
    effort: level === 'persistent' ? 'high' : level,
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface CodexSelectedCapabilityRoot {
  id: string;
  location: {
    type: 'environment';
    environmentId: string;
    path: string;
  };
}

export type PlanEditSource = 'agent' | 'pipeline';

export interface TrackedPlanListRequest {
  projectId: string;
  worktreeId: string;
}

export interface TrackedPlanGetRequest extends TrackedPlanListRequest {
  planId: string;
}

export interface CreateTrackedPlanRequest extends TrackedPlanListRequest {
  proposalRequestId?: string;
  source: TrackedPlanSource;
  content: string;
  id?: string;
  title?: string;
  reviewStatus?: TrackedPlanReviewStatus;
  linkedExecutionId?: string;
  chatId?: string;
  sourceFilePath?: string;
  sourceRepoId?: string;
  initiationSource?: UsageInitiationSource;
}

export interface UpdateTrackedPlanRequest extends TrackedPlanGetRequest {
  expectedRevision?: number;
  expectedSource?: TrackedPlanSource;
  expectedReviewStatus?: TrackedPlanReviewStatus;
  proposalRequestId?: string;
  content?: string;
  title?: string;
  source?: TrackedPlanSource;
  reviewStatus?: TrackedPlanReviewStatus;
  linkedExecutionId?: string;
  approvedAt?: string | null;
  dismissedAt?: string | null;
  hidden?: boolean;
  chatId?: string;
  initiationSource?: UsageInitiationSource;
  lastEditSource?: PlanEditSource;
}

export interface ScriptDescriptor {
  scriptKey: string;
  scriptName: string;
  label: string;
  command: string;
  lifecycle: ScriptLifecyclePhase | 'custom';
  target: 'project' | 'workspace-repo' | 'workspace-root';
  repoId?: string;
  repoName?: string;
  devServerPattern?: ScriptDevServerPattern;
  shell?: CommandShellDefinition;
  interactive?: true;
}

export interface ScriptStartedEvent {
  projectId: string;
  worktreeId: string;
  runId?: string;
  script: ScriptDescriptor;
  invocation:
    | 'automatic-setup'
    | 'manual-run'
    | 'manual-lifecycle'
    | 'workspace-lifecycle';
}

export interface AiGatewayModelEntry extends ConfiguredModelBillingMetadata {
  id: string;
  cursorModelId?: string;
  label: string;
  description?: string;
  showMoreOnly?: boolean;
  recommendedHarness: AiGatewayHarness;
  contextWindow: number;
  supportsPromptCaching: boolean;
  supportsImages?: boolean;
  supportedThinkingLevels: GatewayModelConfig['supportedThinkingLevels'];
  toolSchemaProfile: GatewayModelConfig['toolSchemaProfile'];
  family?: string;
  familyLabel?: string;
  vendor?: string;
  sortOrder?: number;
}

export type GatewayRouteEntry = GatewayModelEntry;

export type ResourceGroupId =
  | 'app'
  | 'browser'
  | 'codex'
  | 'claude'
  | 'chat'
  | 'pipelines'
  | 'terminal'
  | 'scripts'
  | 'other';

export type ResourceProcessKind =
  | 'electron-main'
  | 'electron-renderer'
  | 'electron-utility'
  | 'electron-gpu'
  | 'in-app-browser'
  | 'codex-app-server-pool'
  | 'pipeline-execution'
  | 'pipeline-step'
  | 'chat-provider'
  | 'terminal'
  | 'script'
  | 'hook'
  | 'other';

export interface CodexPoolResourceMetadata {
  poolKeyLabel: string;
  pooled: boolean;
  clientCount: number;
  activeTurnCount: number;
  initialized: boolean;
}

export interface PipelineResourceMetadata {
  executionId: string;
  pipelineId?: string;
  pipelineName?: string;
  jobId?: string;
  childId?: string;
  stepId?: string;
  attempt?: number;
  iteration?: number;
}

export interface BrowserResourceMetadata {
  projectId: string;
  worktreeId: string;
  browserId: string;
  title?: string;
  displayUrl?: string;
  visible: boolean;
  status: BrowserLoadStatus;
}

export interface ScriptResourceMetadata {
  projectId: string;
  worktreeId: string;
  scriptKey: string;
  scriptName: string;
  scriptLabel: string;
  target: ScriptDescriptor['target'];
  repoId?: string;
  repoName?: string;
  invocation?: ScriptStartedEvent['invocation'];
}

export type ResourceMetadata =
  | { type: 'codex-pool'; codexPool: CodexPoolResourceMetadata }
  | { type: 'pipeline'; pipeline: PipelineResourceMetadata }
  | { type: 'browser'; browser: BrowserResourceMetadata }
  | { type: 'script'; script: ScriptResourceMetadata }
  | { type: 'generic' };

export interface AppAdvisorInlineWatcherSetup {
  label?: string;
  followUpInstruction?: string;
  allowDuplicate?: boolean;
  terminalStatuses?: AppAdvisorPipelineTerminalStatus[];
}
