import type { WorkerAgentHelperKind } from '@canopy/protocol/canopy-core';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { ThinkingLevel } from '@canopy/protocol/thinking';

/*
 * Structured helper ports (CAN-9909). A structured helper is one report-only
 * helper model call that returns a JSON value checked by the caller's
 * predicate: local memory consolidation, chat-profile learning and the skill
 * suggestion scan today. The request is a plain in-process object: the caller
 * and the worker that runs it live in the same process (Electron main today,
 * the core daemon once it composes these ports), so prompts never cross a
 * transport and the `worker.agent.helper.run` record keeps only its digest.
 *
 * Each host need is a port:
 * - routing: which harness, SDK model and environment the helper runs with.
 *   Credential and billing lookups stay with the host that owns them;
 *   only the SDK model, harness, Codex provider block and loopback proxy env
 *   come back, never an encryption key.
 * - policy: the stored organization model policy pre-flight.
 * - availability: an on-device-only helper's route must be a local model.
 * - audit: whether the helper was routed through AI Credits or the account
 *   proxy, recorded on the caller's observed task (no prompt or output text).
 * - queue: background helpers run one at a time in priority order.
 * - runner: the provider runtime that runs the routed helper.
 */

/** Usage a helper reports; every field is optional and never invented. */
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
  /** `null` when the model answered with something `isResult` refused. */
  value: T | null;
  usage: StructuredHelperUsage;
}

/** How routing may treat the requested model. */
export interface StructuredHelperRoutingOptions {
  /** One-use owner route, only for the daemon's generators, Split PR and New Bot jobs. */
  proxyTicket?: string;
  /**
   * Only an on-device model may run this helper (bot memory). The route is
   * resolved with the selection preserved and then checked for a local
   * endpoint before any prompt is sent.
   */
  onDeviceOnly: boolean;
  preserveModelSelection?: boolean;
  /** `false` keeps a helper with no way to pay on its own model (refused). */
  personalGatewaySwap?: boolean;
  /** `false` keeps unattended work from spending AI Credits on its own. */
  allowNoNativeAuthFallback?: boolean;
}

/** Await preparation, then call the returned check in the posting turn. */
export type ConnectorReadDispatchGuard = () => Promise<() => void>;

/**
 * A connector read (CAN-10503): the helper may call exactly one tool of a
 * claude.ai account connector, and its raw events go to `onEvent` only. The
 * launch posture is execution-engine's `connector-read-helper-launch.ts`.
 */
export interface StructuredHelperConnectorRead {
  /** Local to the serving worker, never serialized onto a host request. */
  readonly beforeDispatch?: ConnectorReadDispatchGuard;
  /** `mcp__<server>__<tool>`, exactly as the init event lists it. */
  readonly tool: string;
  /** Tools and `mcp__<server>` rules kept out of the model's context. */
  readonly disallowedTools: readonly string[];
  readonly onEvent: (event: unknown) => void;
}

export interface StructuredHelperRequest<T> {
  kind: WorkerAgentHelperKind;
  /** The runner's own label for this helper family. */
  runnerKind: string;
  label: string;
  /** The model chosen for this helper, before routing. */
  model: string;
  thinkingLevel?: ThinkingLevel;
  /** The model's runtime options (thinking, speed) the runner applies. */
  modelConfig?: AgentModelConfig;
  /**
   * A Claude helper saves no session and starts each attempt in a new one,
   * so a retry resends the whole prompt and nothing of it stays on disk.
   */
  ephemeralSession?: boolean;
  /**
   * A Codex helper whose answer did not parse, or failed the output schema,
   * is asked again on a new thread, up to three attempts in all (Workflow
   * Advisor, CAN-9910). Other helpers run once.
   */
  retryMalformedOutput?: boolean;
  workspaceId?: string;
  /**
   * Owner the work is bound to. Property presence is significant: present
   * (even `null`) replaces the owner resolved from the workspace.
   */
  workOwner?: WorkOwner | null;
  /** Working directory the helper process starts in. */
  cwd: string;
  systemPrompt: string;
  userMessage: string;
  schema: Record<string, unknown>;
  resultValidationSchema?: Record<string, unknown>;
  maxTurns: number;
  timeoutMs: number;
  localMemoryEnabled: boolean;
  routing: StructuredHelperRoutingOptions;
  /** Error message used when the stored policy blocks the model. */
  policyRefusalMessage: string;
  /** Observed task the caller started; routing is recorded on it. */
  auditTaskKey?: string;
  /** The caller's cancel; it aborts the helper's controller. */
  signal?: AbortSignal;
  /**
   * The controller the helper runs under. The host aborts it when the
   * deadline (`timeoutMs`, counted from once the working directory is
   * prepared) passes or the worker run is cancelled. A caller that passes
   * its own can tell those apart from its own cancel on `signal`.
   */
  abortController?: AbortController;
  /**
   * Prepares the working directory once the policy pre-flight passes and
   * before any route is resolved, so a refused helper creates nothing.
   */
  prepareCwd?: () => Promise<void>;
  /** Re-checked by the worker right before the provider starts. */
  guardCwd?: () => Promise<void>;
  /**
   * For a portable request (`HELPER_DAEMON_KINDS`), whose prompt may carry
   * text from outside, such as a Slack post: a Claude helper launches as the
   * daemon's Claude helper does, with no settings file, plugin, MCP server,
   * tool or Mod admission env, and never as a terminal worker. A Codex helper
   * is report-only with no MCP server either way.
   */
  isolated?: boolean;
  /**
   * Run as a connector read: only on a native Claude route (the host
   * refuses any other), with its routing fixed to the selected model.
   * Never combined with `isolated`, whose launch has no connector.
   */
  connectorRead?: StructuredHelperConnectorRead;
  isResult: (value: unknown) => value is T;
  onResultRejected?: (payload: unknown) => void;
}

/**
 * Waits out an account-proxy quota failure before the runner retries. The
 * host only carries it from the route to the runner, which calls it with
 * its own failure classification, so the parameter is checked bivariantly.
 */
export type HelperQuotaWait = {
  bivarianceHack(failure: unknown, signal?: AbortSignal): Promise<void>;
}['bivarianceHack'];

export interface HelperRouteRequest {
  model: string;
  workspaceId?: string;
  workOwner?: WorkOwner | null;
  routing: StructuredHelperRoutingOptions;
}

/**
 * A resolved helper route. It holds gateway routes until released, so the
 * holder releases it exactly once when the helper settles.
 */
export interface HelperRouteLease {
  harness: 'claude' | 'codex';
  providerType: 'claude' | 'ollama' | 'codex';
  source: string;
  sdkModel?: string;
  resolvedModel?: string;
  /** Claude proxy / Ollama / E2E-mock env merged into the helper's SDK env. */
  envOverride?: Record<string, string>;
  /** Codex provider block for a routed or local Codex helper. */
  codexConfig?: Record<string, unknown>;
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
  /** Whether the stored organization model policy blocks this model. */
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
  /** Records how the helper was routed on the caller's observed task. */
  routed(
    taskKey: string,
    route: { aiCreditsRouted: boolean; accountProxyRouted: boolean },
  ): void;
}

export interface StructuredHelperRunnerInput<T> {
  helperRunId: string;
  request: StructuredHelperRequest<T>;
  route: HelperRouteLease;
  /** Aborts on the caller's signal, the deadline, or a worker cancel. */
  abortController: AbortController;
}

export interface StructuredHelperRunner {
  run<T>(
    input: StructuredHelperRunnerInput<T>,
  ): Promise<StructuredHelperOutcome<T>>;
}

/** The service a caller runs structured helpers through. */
export interface StructuredHelperService {
  run<T>(
    request: StructuredHelperRequest<T>,
  ): Promise<StructuredHelperOutcome<T>>;
  /**
   * Refuses unless `model` resolves to an on-device route, without running
   * a helper. Throws {@link HELPER_ON_DEVICE_UNAVAILABLE_REASON}.
   */
  assertOnDeviceModel(model: string, signal: AbortSignal): Promise<void>;
}

/** No local worker could take the helper run (no runtime, or none staged). */
export class HelperWorkerUnavailableError extends Error {
  declare readonly cause?: unknown;

  constructor(options?: { cause?: unknown }) {
    super('The helper could not start on the local worker.');
    this.name = 'HelperWorkerUnavailableError';
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

/**
 * A connector read's route is not the signed-in Claude account itself (AI
 * Credits, the account proxy, a model gateway, a substituted model, another
 * harness), where the account's connectors don't exist.
 */
export class HelperConnectorReadRouteError extends Error {
  constructor() {
    super('This helper runs only on your own Claude sign-in.');
    this.name = 'HelperConnectorReadRouteError';
  }
}

/**
 * Whether `route` runs `model` on the signed-in Claude account itself: the
 * Claude-managed source (an allow-list), and none of the routed flags.
 */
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

/**
 * The kinds that run as a connector read, and only as one: the host refuses
 * such a kind without `connectorRead`, and `connectorRead` on any other kind.
 */
export const CONNECTOR_READ_HELPER_KINDS: ReadonlySet<WorkerAgentHelperKind> =
  new Set(['gmail_trigger_poll']);

/**
 * The stored organization model policy blocks the helper's model. It
 * carries the request's own `policyRefusalMessage`.
 */
export class HelperPolicyBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelperPolicyBlockedError';
  }
}

export const HELPER_ON_DEVICE_UNAVAILABLE_REASON =
  'Bot memory requires an on-device helper model.';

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

/**
 * The background helper queue. Callers enqueue their own helper work on it
 * (the host does not); each host process composes one, main today and the
 * core daemon for the helpers it serves.
 */
export interface HelperQueue {
  /**
   * Runs `task` once every pending task of higher priority (lower number)
   * and earlier sequence has run. One task runs at a time.
   */
  enqueue<T>(options: {
    priority: BackgroundHelperPriority;
    task: () => Promise<T>;
    /** If aborted before the task begins, the pending entry is dropped immediately. */
    signal?: AbortSignal;
  }): Promise<T>;
  /** Rejects queued work and refuses new work; a running task finishes. */
  shutdown(): void;
}
