import type { ClaudeModsSkippedEntry } from '@canopy/agent-transcript';
import type { McpServerStatusData } from '@canopy/agent-transcript/chat-state/types';
/*
 * Portable Codex provider contract types (CAN-9909, Lane 3 PR 5).
 *
 * Core-runtime defines only portable contracts and host-extension slots; it
 * never imports Electron, `@canopy/desktop-shared`, `@canopy/execution-engine`,
 * or any Codex runtime implementation.
 */
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import type { AssistantMode } from '@canopy/agent-transcript/chat-state/assistant-mode';
import type { ModelHarness } from '@canopy/agent-transcript/chat-state/model-harnesses';
import type { AiCreditsRoutingState } from '@canopy/agent-transcript/chat-state/types';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type { AiGatewayToolSchemaProfile } from '@canopy/protocol/ai-gateway-models';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { CodexSpeed } from '@canopy/protocol/automations';
import type {
  InterfaceToolName,
  SessionState,
  TurnBinding,
  TurnOrigin,
} from '@canopy/protocol/canopy-core';
import type { ChatModel } from '@canopy/protocol/chat-models';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';

import type {
  AgentChatTarget,
  SessionWorkerProviderRuntime,
} from '../../session';
import type { CodexProviderHostExtensionRegistry } from './index';

export type CodexHostExtension<
  K extends string,
  Fallback = unknown,
> = K extends keyof CodexProviderHostExtensionRegistry
  ? CodexProviderHostExtensionRegistry[K]
  : Fallback;

export type CodexHostParam<
  K extends string,
  Fallback = never,
> = K extends keyof CodexProviderHostExtensionRegistry
  ? CodexProviderHostExtensionRegistry[K]
  : Fallback;

export type CodexJsonValue =
  | string
  | number
  | boolean
  | null
  | CodexJsonValue[]
  | { [key: string]: CodexJsonValue | undefined };

export type CodexWorkerRunEntry =
  | 'attachInteractiveClient'
  | 'codexDelegationRunner'
  | 'runCodexHelperText'
  | 'codexStructuredHelper'
  | 'pipelineAdvisorSdkTurn';

export class CodexRuntimeOutsideWorkerError extends Error {
  constructor(entry: CodexWorkerRunEntry) {
    super(`Codex sessions run through the local worker (${entry}).`);
    this.name = 'CodexRuntimeOutsideWorkerError';
  }
}

export interface CodexWorkerRuntime extends SessionWorkerProviderRuntime {
  readonly harness: 'codex';
}

export type CodexConfigValueContract =
  | string
  | number
  | boolean
  | null
  | CodexConfigValueContract[]
  | { [key: string]: CodexConfigValueContract | undefined };

export type CodexConfigContract = {
  [key: string]: CodexConfigValueContract | undefined;
};

export interface CodexCompatibleInvocation {
  runtimeModel: string;
  envOverride: Record<string, string>;
  codexConfig: CodexConfigContract;
}

interface CodexNativeTurn {
  threadId: string;
  turnId: string;
}

interface CodexInputBinding {
  submissionId?: string;
  userMessageId?: string;
}

/** Root-only source evidence. This callback is never an admission/control path. */
export type CodexTurnLifecycleObservation =
  | (CodexNativeTurn &
      CodexInputBinding & {
        type: 'turn-started';
        origin: Extract<TurnOrigin, 'user' | 'autonomous' | 'restart'>;
        merged?: boolean;
        startedAtMs?: number | null;
      })
  | (CodexNativeTurn & CodexInputBinding & { type: 'input-bound' })
  | (CodexNativeTurn & {
      type: 'turn-completed';
      status: 'completed' | 'failed' | 'interrupted';
      error?: string;
      completedAtMs?: number | null;
      durationMs?: number | null;
    })
  | {
      type: 'session-state';
      threadId: string;
      turnId?: string;
      state: SessionState['state'];
    };

/** The client's evidence plus the session's own terminal for an execution's input. */
export type CodexTurnTrackerObservation =
  | CodexTurnLifecycleObservation
  | {
      type: 'execution-ended';
      userMessageId: string;
      status: 'completed' | 'failed' | 'interrupted';
    };

export type { DeliveryHistoryVerdict } from '../../../chat/host/turn-edges/port';

export type CodexThreadSandboxKind = 'profile' | 'legacy';

export type CodexPlatformOperatingSystem = 'darwin' | 'linux' | 'win32';

export const CODEX_CANOPY_READ_ONLY_PROFILE = 'canopy_read_only';
export const CODEX_DANGER_FULL_ACCESS_PROFILE = ':danger-full-access';

export const CODEX_DELEGATION_PLANNING_CONTINUATION =
  '<system_instruction>The parent chat started planning, so the rest of this task is read-only: shell commands and file edits can no longer write. Continue the interrupted request without writing, and report any changes that are still needed.</system_instruction>';

export const CODEX_DELEGATION_GRANTS_REVOKED_CONTINUATION =
  "<system_instruction>The parent chat's rules no longer allow writes within your granted paths, so the rest of this task is read-only: shell commands can no longer write, and each file edit needs the parent's approval. Continue the interrupted request, and report any changes that are still needed.</system_instruction>";

export interface CodexMcpLauncherCommandContract {
  readonly command: string;
  readonly args: readonly string[];
}

export type CodexSpeedRouteProfileContract =
  | 'codex-native'
  | 'account-proxy'
  | 'ai-credits'
  | 'org-gateway'
  | 'ollama'
  | 'cursor'
  | 'foreign'
  | 'unknown';

export interface CodexSpeedRouteFactsContract {
  modelSelection: 'explicit' | 'auto';
  runtimeModel: string | null;
  equivalentModels?: readonly string[];
  modelSource: CodexHostExtension<'modelHarnessSource', string> | null;
  harness: ModelHarness | null;
  routeProfile: CodexSpeedRouteProfileContract;
}

export interface CodexSpeedAdmissionContract {
  readonly speed: CodexSpeed;
  readonly availability: CodexHostExtension<'codexSpeedAvailability'>;
  readonly generation: number;
  readonly routeProfile: CodexSpeedRouteProfileContract;
}

export interface CodexSpeedRouteEvidenceContract {
  modelSelection?: 'explicit' | 'auto';
  selectedModel?: string | null;
  runtimeModel?: string | null;
  modelSource?: CodexHostParam<'modelHarnessSource', null>;
  harness: ModelHarness | null | undefined;
  providerType?: AgentProviderType | null;
  gateway?: 'ai-credits' | 'org-gateway' | null;
  codexConfig?: Readonly<Record<string, unknown>> | null;
  environment?: Readonly<Record<string, string | undefined>> | null;
  mockProvider?: boolean;
  unresolvedRoute?: boolean;
}

export interface CodexSpeedTurnFailureContract {
  readonly codexErrorInfo?: unknown;
  readonly message?: string;
}

export interface CodexForkOptionsContract {
  cwd: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  sourceThreadId: string;
  sourceProjectId?: string;
  sourceWorktreeId?: string;
  sourceChatId?: string;
  pluginSelections?: ChatTabPluginSelections;
  codexMultiAgentEnabled?: boolean;
  codexMaxConcurrentSubagents?: number | null;
  modelConfig?: AgentModelConfig;
  /** @deprecated Use modelConfig.speed. */
  codexFastModeEnabled?: boolean;
  onForked?: (threadId: string) => Promise<void>;
}

export interface CodexCapabilityTransitionInputContract {
  projectId: string;
  worktreeId: string;
  chatId: string;
  sourceThreadId: string;
  pluginSelections: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  selectedRepoId?: string;
  model?: ChatModel;
  multiAgentEnabled?: boolean;
  maxConcurrentSubagents?: number | null;
  localMemoryEnabled: boolean;
  assistantMode?: AssistantMode;
  codeGraphToolsAdvertised?: boolean;
  interfaceTools?: readonly InterfaceToolName[];
  approvalMode?: ApprovalMode;
  aiCreditsRouted?: boolean;
  providerType?: CodexHostParam<'codexReasoningProviderType', never>;
}

export interface CodexCapabilityTransitionContract {
  handle: CodexHostExtension<'codexThreadHandle'>;
  snapshotId: string;
  releaseRoutes(): Promise<void>;
}

export interface CodexRuntimeEnvironmentProfileContract {
  readonly environment: Record<string, string>;
  readonly logicalWorkspaceEnvironmentId: string;
  readonly secretVersionFingerprint?: string;
}

export interface CodexDiscoveryOptionsContract {
  cwd: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  extraEnv?: Record<string, string>;
  selectedCapabilityRoots?: CodexHostParam<
    'codexSelectedCapabilityRoot',
    never
  >[];
  strictEmptyMcpConfig?: boolean;
  safeProjectDiscovery?: boolean;
}

export interface CodexDiscoveryResultContract {
  slashCommands: CodexHostExtension<'slashCommandData', unknown>[];
  mcpServers: McpServerStatusData[];
  skippedMods?: ClaudeModsSkippedEntry[];
}

export interface CodexSpeedRouteInputsContract {
  workspaceId?: string;
  model: string | null;
  modelSelection: 'explicit' | 'auto';
  executionHarness?: ModelHarness;
  aiCreditsRouting?: AiCreditsRoutingState;
  subscriptionBillingOverride?: boolean;
  ownerScope?: CodexHostParam<'aiCreditsScopeRequest', never>;
}

export interface CodexBuildDynamicToolSpecsOptionsContract {
  includeWorktreeActions?: boolean;
  mode?: 'worktree' | 'cowork' | 'minimal';
  isCodeReview?: boolean;
  includeCodeGraph?: boolean;
  includeLedger?: boolean;
  includeSecretRequests?: boolean;
  includeChatVisuals: boolean;
  includeShowFiles?: boolean;
  toolSchemaProfile?: AiGatewayToolSchemaProfile;
}

export interface CodexDelegationPreparationContract {
  readonly waitForQuotaRecovery?: CodexHostExtension<'accountProxyQuotaWait'>;
  readonly recheckAllowedModel?: () => Promise<string | undefined>;
  readonly env?: Readonly<Record<string, string>>;
  readonly runtimeRoots?: readonly string[];
  readonly commandEnvironment?: {
    readonly commandPath: string;
    readonly toolchainReadRoots: readonly string[];
    readonly temporaryDirectory: string;
  };
  readonly codexConfig?: CodexConfigContract;
  readonly codexConfigArgs?: readonly string[];
  readonly selectedCapabilityRoots?: readonly CodexHostExtension<
    'codexSelectedCapabilityRoot',
    unknown
  >[];
  readonly capabilitySnapshotId?: string;
  readonly includeCanopySecrets?: boolean;
  readonly workspaceEnvironmentId?: string;
  readonly secretVersionFingerprint?: string;
  readonly model?: string;
  readonly modelConfig?: AgentModelConfig;
  readonly provider?: string;
  readonly approvalMode?: ApprovalMode;
  readonly nativePolicy?: CodexHostExtension<'delegationNativePolicy'>;
  readonly workspaceReadRoots?: readonly string[];
  readonly readRoots?: readonly string[];
  readonly writePaths?: readonly string[];
  readonly gitRoots?: readonly string[];
  readonly gitPrivateRoots?: readonly string[];
  readonly extraDeveloperInstructions?: string;
  readonly canopyTools?: CodexHostExtension<'delegateCanopyTools'>;
  readonly ledgerTools?: CodexHostExtension<'childLedgerTools'>;
  readonly capabilityReload?: CodexHostExtension<'delegationCapabilityReloadHost'>;
  readonly recordModelRejection?: (input: {
    readonly requestedModel: string;
    readonly error: unknown;
  }) => void;
  readonly release?: () => Promise<void> | void;
}

export interface CodexAmbientSecretEnvContract {
  readonly env: Readonly<Record<string, string>>;
  attached(): void;
  dispose(): void;
}

export type CodexChatEventDropGate =
  | 'router_stamp_mismatch'
  | 'router_no_route'
  | 'router_stale_codex_root_error'
  | 'router_deferred_tools_suppressed'
  | 'turn_root_refused'
  | 'codex_root_completion_stale'
  | 'codex_root_output_stale';

export interface CodexChatEventDrop {
  projectId: string;
  worktreeId: string;
  chatId: string;
  providerType?: AgentProviderType;
  gate: CodexChatEventDropGate;
  reason: string;
  data: unknown;
  turnUserMessageId?: string;
  providerThreadId?: string;
  providerTurnId?: string;
}

export type CodexTurnLifecycleBinding = TurnBinding;
export type CodexChatTarget = AgentChatTarget;
export type CodexPersistedChatMessage = PersistedChatMessage;
