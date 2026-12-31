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
  omitEnv?: (name: string) => boolean;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  settingSources?: SettingSource[];
  claudeModAdmission?: ClaudeModAdmissionLaunch;
  strictMcpConfig?: boolean;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  admitDisplacedLaunch?: AdmitDisplacedClaudeHelper;
  connectorRead?: ClaudeConnectorRead;
}

export interface CodexStructuredHelperQueryOptions<
  T,
> extends StructuredHelperQueryOptions<T> {
  combinedPrompt: string;
  permissionMode?: 'read-only' | 'report-only';
  codexConfigOverride?: CodexConfig;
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
