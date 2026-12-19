import type {
  SettingSource,
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import {
  getExecutionHarnessForModel,
  getProviderForModel,
  type AgentModelConfig,
  type AgentProviderType,
  type ThinkingLevel,
} from '../types';
import type { CodexConfig } from '@canopy/execution-engine/lib/codex-model-config';
import type { HelperAgentPluginRuntime } from './helper-agent-plugins';
import type { HelperTranscriptObserver } from './helper-transcript';
import {
  getStructuredHelperQueryErrorUsage,
  StructuredHelperQueryError,
} from '@canopy/execution-engine/lib/helper-error-usage';
import type { ClaudeModAdmissionLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { AdmitDisplacedClaudeHelper } from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import {
  formatClaudeStreamError,
  runClaudeStructuredHelperQuery as runEngineClaudeStructuredHelperQuery,
  type ClaudeModAdmissionLaunchProvider,
  type ClaudeModAdmissionLaunchRequest,
} from '@canopy/execution-engine/node/lib/claude-structured-helper-query';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { ClaudeConnectorRead } from '@canopy/execution-engine/node/lib/connector-read-helper-launch';
import type {
  TransientAgentRetryNotice,
  TransientAgentRetryOptions,
} from '@canopy/execution-engine/agent-failures/transient-retry';

/*
 * The structured helper query for Electron main and pipeline steps. The
 * Claude query itself lives in execution-engine (CAN-9909 B2), where the
 * core daemon's agent host runs it too; this module adds main's Mod
 * admission provider and the Codex runner seam.
 */

export {
  formatClaudeStreamError,
  getStructuredHelperQueryErrorUsage,
  StructuredHelperQueryError,
};
export type {
  ClaudeModAdmissionLaunchProvider,
  ClaudeModAdmissionLaunchRequest,
};

let claudeModAdmissionLaunchProvider: ClaudeModAdmissionLaunchProvider | null =
  null;

export function setClaudeModAdmissionLaunchProvider(
  provider: ClaudeModAdmissionLaunchProvider | null,
): void {
  claudeModAdmissionLaunchProvider = provider;
}

interface StructuredHelperQueryOptions<T> {
  waitForQuotaRecovery?: TransientAgentRetryOptions<T>['waitForQuotaRecovery'];
  repoPath: string;
  model: string;
  systemPrompt: string;
  userMessage: string;
  /**
   * Resolved opt-in local memory preference (CAN-1969). When `true`,
   * harness-native memory is suppressed on the helper launch; when `false`,
   * provider defaults apply. Electron-main callers read the preferences file;
   * subprocess callers resolve it via `localMemoryEnabledFromEnv()`.
   */
  localMemoryEnabled: boolean;
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  workspaceId?: string;
  transcriptObserver?: HelperTranscriptObserver;
  pluginRuntime?: HelperAgentPluginRuntime;
  schema: Record<string, unknown>;
  isResult: (value: unknown) => value is T;
  onTransientRetry?: (
    notice: TransientAgentRetryNotice,
  ) => void | Promise<void>;
}

export interface ClaudeStructuredHelperQueryOptions<
  T,
> extends StructuredHelperQueryOptions<T> {
  provider: 'claude' | 'ollama';
  maxTurns: number;
  abortController?: AbortController;
  claudeEnvOverride?: Record<string, string>;
  /** Names removed from the child env after every other source. */
  omitEnv?: (name: string) => boolean;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  settingSources?: SettingSource[];
  /** Host-resolved launch restrictions. When absent, the installed host provider is used. */
  claudeModAdmission?: ClaudeModAdmissionLaunch;
  /**
   * Restrict the launch to the MCP servers passed in `pluginRuntime`, ignoring
   * every other source, including the signed-in account's connectors, which
   * `settingSources` does not govern.
   */
  strictMcpConfig?: boolean;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  /** The displaced Claude launch gate for each attempt (CAN-9909); see the engine query. */
  admitDisplacedLaunch?: AdmitDisplacedClaudeHelper;
  /** Run as a connector read (CAN-10503); see execution-engine's launch. */
  connectorRead?: ClaudeConnectorRead;
}

export interface CodexStructuredHelperQueryOptions<
  T,
> extends StructuredHelperQueryOptions<T> {
  combinedPrompt: string;
  /**
   * `report-only` keeps structured generation available while denying the
   * model access to workspace/user files, network tools, MCP servers, and
   * selected capabilities. Defaults to the normal read-only helper posture.
   */
  permissionMode?: 'read-only' | 'report-only';
  /**
   * Thread-scoped Codex provider config used when AI Credits routing is
   * active. Plain data resolved in the main process — no
   * boundary violation. When set, `model` should already be the gateway slug.
   */
  codexConfigOverride?: CodexConfig;
  /** Gateway bearer-token env for the routed Codex path. */
  abortController?: AbortController;
  runner: CodexStructuredHelperRunner;
}

export interface StructuredHelperQueryResult<T> {
  value: T | null;
  usage: HelperUsage;
}

export interface CodexStructuredHelperRunner {
  run<T>(
    options: Omit<CodexStructuredHelperQueryOptions<T>, 'runner'>,
  ): Promise<StructuredHelperQueryResult<T>>;
}

/**
 * Provider for helper transcript/runner purposes; never throws.
 *
 * AI Credits routing hands helpers a gateway slug (for example
 * `anthropic/claude-sonnet-5.5`) that is not a registry model id, so
 * `requireProviderForModel` would reject it before the first attempt. Gateway
 * slugs are attributed to the harness that runs them instead (CAN-3866).
 */
export function resolveHelperTranscriptProvider(
  model: string,
  executionHarness?: 'claude' | 'codex',
): AgentProviderType {
  const registryProvider = getProviderForModel(model);
  if (registryProvider) {
    return registryProvider;
  }
  if (executionHarness) {
    return executionHarness;
  }
  try {
    return getExecutionHarnessForModel(model) === 'codex' ? 'codex' : 'claude';
  } catch {
    return 'claude';
  }
}

export { formatBranchAsTitle } from '@canopy/protocol/pull-requests';

export async function runClaudeStructuredHelperQuery<T>(
  options: ClaudeStructuredHelperQueryOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  return runEngineClaudeStructuredHelperQuery({
    ...options,
    ...(claudeModAdmissionLaunchProvider
      ? { claudeModAdmissionLaunchProvider }
      : {}),
  });
}

export async function runCodexStructuredHelperQuery<T>(
  options: CodexStructuredHelperQueryOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  const { runner, ...request } = options;
  return runner.run(request);
}
