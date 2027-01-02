import type {
  WorkerAgentHelperKind,
  WorkerAgentVoiceRoute,
} from '@canopy/protocol/canopy-core';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

export interface StructuredHelperUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  totalCostUsd?: number;
  messageCount?: number;
  assistantMessageCount?: number;
}

export interface StructuredHelperOutcome<T> {
  value: T | null;
  usage: StructuredHelperUsage;
}

export interface StructuredHelperRoutingOptions {
  proxyTicket?: string;
  onDeviceOnly: boolean;
  preserveModelSelection?: boolean;
  personalGatewaySwap?: boolean;
  allowNoNativeAuthFallback?: boolean;
}

export type ConnectorReadDispatchGuard = () => Promise<() => void>;

export interface StructuredHelperConnectorRead {
  readonly beforeDispatch?: ConnectorReadDispatchGuard;
  readonly tool: string;
  readonly disallowedTools: readonly string[];
  readonly onEvent: (event: unknown) => void;
}

export interface StructuredHelperRequest<T> {
  kind: WorkerAgentHelperKind;
  runnerKind: string;
  label: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  ephemeralSession?: boolean;
  retryMalformedOutput?: boolean;
  workspaceId?: string;
  workOwner?: WorkOwner | null;
  cwd: string;
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  resultValidationSchema?: Record<string, unknown>;
  maxTurns: number;
  timeoutMs: number;
  localMemoryEnabled: boolean;
  routing: StructuredHelperRoutingOptions;
  voice?: WorkerAgentVoiceRoute;
  leaseBilledRoute?: true;
  policyRefusalMessage: string;
  auditTaskKey?: string;
  signal?: AbortSignal;
  abortController?: AbortController;
  prepareCwd?: () => Promise<void>;
  guardCwd?: () => Promise<void>;
  isolated?: boolean;
  connectorRead?: StructuredHelperConnectorRead;
  isResult: (value: unknown) => value is T;
  onResultRejected?: (payload: unknown) => void;
}

export type HelperQuotaWait = {
  bivarianceHack(failure: unknown, signal?: AbortSignal): Promise<void>;
}['bivarianceHack'];

export interface HelperRouteRequest {
  model: string;
  workspaceId?: string;
  workOwner?: WorkOwner | null;
  routing: StructuredHelperRoutingOptions;
  voice?: WorkerAgentVoiceRoute;
  leaseBilledRoute?: true;
  accountProxyParentSessionId?: string;
}

export interface HelperRouteLease {
  readonly beforeDispatch?: ConnectorReadDispatchGuard;
  readonly serviceLogin?: true;
  readonly revoked?: AbortSignal;
  harness: 'claude' | 'codex';
  providerType: 'claude' | 'ollama' | 'codex';
  source: string;
  sdkModel?: string;
  resolvedModel?: string;
  envOverride?: Record<string, string>;
  codexConfig?: Record<string, unknown>;
  thinkingLevel?: ThinkingLevel;
  workOwner?: WorkOwner;
  aiCreditsRouted: boolean;
  modelGatewayRouted?: boolean;
  accountProxyRouted?: boolean;
  waitForQuotaRecovery?: HelperQuotaWait;
  release(): void;
}

export interface HelperRouteHost {
  resolve(
    request: HelperRouteRequest,
    signal: AbortSignal,
  ): Promise<HelperRouteLease>;
}

export interface HelperPolicyPreflight {
  isBlocked(
    request: {
      model: string;
      workspaceId?: string;
      workOwner?: WorkOwner | null;
    },
    signal?: AbortSignal,
  ): Promise<boolean>;
}

export interface HelperAudit {
  routed(
    taskKey: string,
    route: { aiCreditsRouted: boolean; accountProxyRouted: boolean },
  ): void;
}

export interface StructuredHelperRunnerInput<T> {
  helperRunId: string;
  request: StructuredHelperRequest<T>;
  route: HelperRouteLease;
  abortController: AbortController;
}

export interface StructuredHelperRunner {
  run<T>(
    input: StructuredHelperRunnerInput<T>,
  ): Promise<StructuredHelperOutcome<T>>;
}

export interface StructuredHelperService {
  run<T>(
    request: StructuredHelperRequest<T>,
  ): Promise<StructuredHelperOutcome<T>>;
  assertOnDeviceModel(model: string, signal: AbortSignal): Promise<void>;
}

export class HelperWorkerUnavailableError extends Error {
  declare readonly cause?: unknown;

  constructor(options?: { cause?: unknown }) {
    super('The helper could not start on the local worker.');
    this.name = 'HelperWorkerUnavailableError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

export class HelperConnectorReadRouteError extends Error {
  constructor() {
    super('This helper runs only on your own Claude sign-in.');
    this.name = 'HelperConnectorReadRouteError';
  }
}

export function isNativeClaudeHelperRoute(
  route: HelperRouteLease,
  model: string,
): boolean {
  return (
    route.source === 'claude-managed' &&
    route.harness === 'claude' &&
    route.providerType === 'claude' &&
    route.envOverride === undefined &&
    route.codexConfig === undefined &&
    !route.aiCreditsRouted &&
    route.modelGatewayRouted !== true &&
    route.accountProxyRouted !== true &&
    (route.resolvedModel ?? model) === model &&
    (route.sdkModel ?? model) === model
  );
}

export const CONNECTOR_READ_HELPER_KINDS: ReadonlySet<WorkerAgentHelperKind> =
  new Set(['gmail_trigger_poll']);

export class HelperPolicyBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelperPolicyBlockedError';
  }
}

export const HELPER_ON_DEVICE_UNAVAILABLE_REASON =
  'Bot memory requires an on-device helper model.';

export class HelperOnDeviceUnavailableError extends Error {
  declare readonly cause: unknown;
  constructor(cause: unknown) {
    super(HELPER_ON_DEVICE_UNAVAILABLE_REASON);
    this.cause = cause;
    this.name = 'HelperOnDeviceUnavailableError';
  }
}

export const BACKGROUND_HELPER_PRIORITIES = {
  branchNaming: 0,
  chatMetadata: 1,
  worktreeSummary: 2,
  memoryConsolidation: 3,
  memoryImport: 4,
  skillSuggestions: 5,
} as const;

export type BackgroundHelperPriority =
  (typeof BACKGROUND_HELPER_PRIORITIES)[keyof typeof BACKGROUND_HELPER_PRIORITIES];

export interface HelperQueue {
  enqueue<T>(options: {
    priority: BackgroundHelperPriority;
    task: () => Promise<T>;
    signal?: AbortSignal;
  }): Promise<T>;
  shutdown(): void;
}
