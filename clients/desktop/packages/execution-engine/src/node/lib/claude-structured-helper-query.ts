import {
  type McpServerConfig,
  type Options as ClaudeQueryOptions,
  type SdkPluginConfig,
  type SettingSource,
  type SpawnOptions,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { claudeQuery } from '../claude/claude-query';
import { buildClaudeThinkingOptions } from '../../execution-types';
import {
  clampThinkingLevelForModel,
  isOllamaModel,
  stripOllamaModelPrefix,
} from '../../model-catalog';
import type { AgentModelConfig } from '@canopy/protocol/agent-model-config';
import type { ThinkingLevel } from '../../types/thinking';
import type { ResolveEnvironmentRequest } from '../../types/user-environment';
import {
  getBundledClaudeBinaryPath,
  getBundledRgBinaryPath,
  getEnhancedEnv,
} from '../../pipelines/config-paths';
import { CLAUDE_SESSION_TITLE_OPT_OUT_ENV } from '../claude-session-title';
import { claudeNativeMemoryOptions } from './native-memory';
import {
  extractStructuredToolInput,
  parseStructuredJsonResult,
} from '../../lib/claude-structured-output';
import { StructuredHelperQueryError } from '../../lib/helper-error-usage';
import type { HelperUsage } from '../../lib/helper-usage';
import {
  runWithTransientAgentRetry,
  type TransientAgentRetryNotice,
  type TransientAgentRetryOptions,
} from '../../agent-failures/transient-retry';
import {
  AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT,
  readClaudeRetrySessionId,
} from '../../agent-failures/resume';
import {
  effectiveClaudeConfigDir,
  filterToClaudeModLaunchPlugins,
  isClaudeLaunchCwdInside,
  isSameClaudePath,
  mergeClaudeModAdmissionSettings,
  parseClaudeModAdmissionEnvelope,
  readClaudeModAdmissionEnvelope,
  type ClaudeModAdmissionLaunch,
} from '../plugins/claude-mod-admission';
import { getBrandEnv } from '../../brand/env';
import { withStepAgentSettings } from '../../builtin-actions/agent-prompt/step-agent-settings';
import { TOOL_APPROVALS_ENV } from '../../builtin-actions/agent-prompt/tool-approvals';
import type {
  AdmitDisplacedClaudeHelper,
  DisplacedClaudeHelperLaunch,
} from './displaced-claude-launch';
import {
  assertConnectorRead,
  CONNECTOR_READ_ENV,
  CONNECTOR_READ_FAILED_MESSAGE,
  ConnectorReadUnavailableError,
  connectorReadInitStatus,
  connectorReadQueryOptions,
  type ClaudeConnectorRead,
  type ConnectorReadInitStatus,
} from './connector-read-helper-launch';
import {
  isIsolatedHelperOmittedEnv,
  isolatedHelperClaudeModAdmission,
} from './isolated-helper-launch';

export interface ClaudeModAdmissionLaunchRequest {
  cwd: string;
  settingSources: readonly SettingSource[];
  plugins: readonly (SdkPluginConfig & {
    pluginId?: string;
    sourcePath?: string;
  })[];
  environment?: ResolveEnvironmentRequest;
}

export type ClaudeModAdmissionLaunchProvider = (
  request: ClaudeModAdmissionLaunchRequest,
) => Promise<ClaudeModAdmissionLaunch | undefined>;

export interface ClaudeHelperPluginRuntime {
  claudePlugins: readonly (SdkPluginConfig & {
    pluginId?: string;
    sourcePath?: string;
  })[];
  claudeMcpServers: Record<string, McpServerConfig>;
}

export interface ClaudeHelperTranscriptObserver {
  appendEvent: (event: unknown) => void | Promise<void>;
  markAttempt?: (attempt: number) => void | Promise<void>;
  markSessionId?: (sessionId: string) => void | Promise<void>;
}

export interface ClaudeStructuredHelperQueryOptions<T> {
  waitForQuotaRecovery?: TransientAgentRetryOptions<T>['waitForQuotaRecovery'];
  repoPath: string;
  model: string;
  systemPrompt: string;
  userMessage: string;
  localMemoryEnabled: boolean;
  thinkingLevel?: ThinkingLevel;
  modelConfig?: AgentModelConfig;
  ephemeralSession?: boolean;
  workspaceId?: string;
  transcriptObserver?: ClaudeHelperTranscriptObserver;
  pluginRuntime?: ClaudeHelperPluginRuntime;
  schema: Record<string, unknown>;
  isResult: (value: unknown) => value is T;
  onTransientRetry?: (
    notice: TransientAgentRetryNotice,
  ) => void | Promise<void>;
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
  claudeModAdmissionLaunchProvider?: ClaudeModAdmissionLaunchProvider;
  strictMcpConfig?: boolean;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  admitDisplacedLaunch?: AdmitDisplacedClaudeHelper;
  connectorRead?: ClaudeConnectorRead;
  restrictSettings?: (
    settings: ClaudeQueryOptions['settings'],
  ) => ClaudeQueryOptions['settings'];
}

export interface ClaudeStructuredHelperQueryResult<T> {
  value: T | null;
  usage: HelperUsage;
}

function resolveAgentEnvironment(
  workspaceId: string | undefined,
): ResolveEnvironmentRequest {
  return workspaceId ? { runtime: 'agent', workspaceId } : { runtime: 'agent' };
}

function captureClaudeUsage(usage: HelperUsage, event: unknown): void {
  const record = toRecord(event);
  const usageRecord = toRecord(record?.usage);
  if (usageRecord) {
    usage.inputTokens = readNumberField(usageRecord, 'input_tokens');
    usage.outputTokens = readNumberField(usageRecord, 'output_tokens');
    usage.cacheReadInputTokens = readNumberField(
      usageRecord,
      'cache_read_input_tokens',
    );
    usage.cacheCreationInputTokens = readNumberField(
      usageRecord,
      'cache_creation_input_tokens',
    );
  }
  const totalCostUsd = record
    ? readNumberField(record, 'total_cost_usd')
    : undefined;
  if (totalCostUsd !== undefined) {
    usage.totalCostUsd = totalCostUsd;
  }
  usage.messageCount = 1;
  usage.assistantMessageCount = 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readStringField(
  record: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = record[field];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function readNumberField(
  record: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = record[field];
  return typeof value === 'number' ? value : undefined;
}

export function formatClaudeStreamError(event: unknown): string | undefined {
  const record = toRecord(event);
  if (!record) {
    return undefined;
  }

  if (record.type === 'error') {
    const errorRecord = toRecord(record.error);
    const message =
      readStringField(record, 'message') ??
      readStringField(record, 'error') ??
      (errorRecord ? readStringField(errorRecord, 'message') : undefined);
    return message ? `Claude query failed: ${message}` : 'Claude query failed';
  }

  if (record.type === 'assistant') {
    const error = readStringField(record, 'error');
    if (error) {
      const message = readStringField(record, 'message');
      return message
        ? `Claude SDK error: ${error}: ${message}`
        : `Claude SDK error: ${error}`;
    }
  }

  if (record.type === 'result' && record.is_error === true) {
    const errors = Array.isArray(record.errors)
      ? record.errors.filter(
          (value): value is string =>
            typeof value === 'string' && value.trim().length > 0,
        )
      : [];
    const result = readStringField(record, 'result');
    const message = errors.join('; ') || result;
    return message ? `Claude query failed: ${message}` : 'Claude query failed';
  }

  return undefined;
}

function withoutEnv(
  env: Record<string, string | undefined>,
  omit: ((name: string) => boolean) | undefined,
): Record<string, string | undefined> {
  if (!omit) return env;
  for (const name of Object.keys(env)) if (omit(name)) delete env[name];
  return env;
}

async function runClaudeStructuredHelperQueryAttempt<T>(
  options: ClaudeStructuredHelperQueryOptions<T>,
  captureEvent: (event: unknown) => void,
  resumeSessionId: string | undefined,
  rememberSessionId: (sessionId: string) => void,
  displaced: DisplacedClaudeHelperLaunch | undefined,
): Promise<ClaudeStructuredHelperQueryResult<T>> {
  const thinkingOptions = options.thinkingLevel
    ? buildClaudeThinkingOptions(
        clampThinkingLevelForModel(options.thinkingLevel, options.model),
      )
    : undefined;
  const read = options.connectorRead;
  const pluginRuntime: ClaudeHelperPluginRuntime = (read
    ? undefined
    : options.pluginRuntime) ?? {
    claudePlugins: [],
    claudeMcpServers: {},
  };
  const requestedSettingSources: SettingSource[] = read
    ? []
    : (options.settingSources ?? ['user', 'project', 'local']);
  const claudeModAdmissionLaunchProvider =
    options.claudeModAdmissionLaunchProvider;
  const hostAdmission = read
    ? isolatedHelperClaudeModAdmission(options.repoPath)
    : displaced
      ? displaced.claudeModAdmission
      : (options.claudeModAdmission ??
        (claudeModAdmissionLaunchProvider
          ? await claudeModAdmissionLaunchProvider({
              cwd: options.repoPath,
              settingSources: requestedSettingSources,
              plugins: pluginRuntime.claudePlugins,
              environment: resolveAgentEnvironment(options.workspaceId),
            })
          : undefined));
  const stepEnvelope =
    displaced || hostAdmission || claudeModAdmissionLaunchProvider
      ? undefined
      : parseClaudeModAdmissionEnvelope(
          getBrandEnv(process.env, 'CLAUDE_MOD_ADMISSION'),
        );
  const childRepoOfStep =
    stepEnvelope !== undefined &&
    isClaudeLaunchCwdInside(stepEnvelope.cwd, options.repoPath);
  const settingSources: SettingSource[] = childRepoOfStep
    ? stepEnvelope.settingSources.includes('user')
      ? ['user']
      : []
    : requestedSettingSources;
  const stepAdmission =
    stepEnvelope === undefined
      ? undefined
      : childRepoOfStep
        ? stepEnvelope
        : readClaudeModAdmissionEnvelope(
            getBrandEnv(process.env, 'CLAUDE_MOD_ADMISSION'),
            { cwd: options.repoPath, settingSources },
          );
  if (stepAdmission?.claudeConfigDir) {
    const helperEnv = getEnhancedEnv({
      environment: resolveAgentEnvironment(options.workspaceId),
    });
    if (
      !isSameClaudePath(
        effectiveClaudeConfigDir(
          helperEnv.CLAUDE_CONFIG_DIR,
          options.repoPath,
          helperEnv.HOME,
        ),
        stepAdmission.claudeConfigDir,
      )
    ) {
      throw new Error(
        'Claude Mod admission checked a different Claude config folder than this helper uses.',
      );
    }
  }
  const claudeModAdmission = hostAdmission ?? stepAdmission;
  const queryPlugins = read
    ? []
    : hostAdmission
      ? [...hostAdmission.plugins]
      : stepAdmission
        ? filterToClaudeModLaunchPlugins(
            pluginRuntime.claudePlugins,
            stepAdmission,
          )
        : pluginRuntime.claudePlugins;
  const nativeMemoryOptions = claudeNativeMemoryOptions(
    read ? true : options.localMemoryEnabled,
    thinkingOptions?.settings,
  );
  const admissionSettings = claudeModAdmission?.settings
    ? mergeClaudeModAdmissionSettings(
        nativeMemoryOptions.settings ?? {},
        claudeModAdmission.settings,
      )
    : undefined;
  const childEnv = displaced
    ? { ...displaced.env, ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV }
    : {
        ...getEnhancedEnv({
          environment: resolveAgentEnvironment(options.workspaceId),
        }),
        ...options.claudeEnvOverride,
        ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
      };
  const disallowedTools = displaced
    ? [...new Set([...(options.disallowedTools ?? []), 'ScheduleWakeup'])]
    : options.disallowedTools;
  const abortController =
    options.abortController ?? (read ? new AbortController() : undefined);
  const queryResult = claudeQuery({
    prompt: resumeSessionId
      ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
      : options.userMessage,
    options: withStepAgentSettings({
      cwd: options.repoPath,
      model: isOllamaModel(options.model)
        ? stripOllamaModelPrefix(options.model)
        : options.model,
      maxTurns: options.maxTurns,
      abortController,
      pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
      ...(options.spawnClaudeCodeProcess
        ? { spawnClaudeCodeProcess: options.spawnClaudeCodeProcess }
        : {}),
      env: displaced
        ? childEnv
        : {
            ...withoutEnv(
              childEnv,
              read ? isIsolatedHelperOmittedEnv : options.omitEnv,
            ),
            ...(read ? CONNECTOR_READ_ENV : {}),
          },
      sandbox: {
        ripgrep: {
          command: getBundledRgBinaryPath(),
        },
      },
      permissionMode: 'plan',
      settingSources,
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.allowedTools ? { allowedTools: options.allowedTools } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      systemPrompt: options.systemPrompt,
      mcpServers: pluginRuntime.claudeMcpServers,
      ...(options.strictMcpConfig || displaced
        ? { strictMcpConfig: true }
        : {}),
      ...(displaced
        ? {
            managedSettings: displaced.managedSettings,
            hooks: {
              PreToolUse: [
                { hooks: [displaced.preToolUse], onFailure: 'block' as const },
              ],
            },
          }
        : {}),
      ...(queryPlugins.length > 0
        ? {
            plugins: queryPlugins.map((plugin) => ({
              type: plugin.type,
              path: plugin.path,
            })),
          }
        : {}),
      ...(thinkingOptions ?? {}),
      ...nativeMemoryOptions,
      ...(admissionSettings ? { settings: admissionSettings } : {}),
      ...(options.restrictSettings
        ? {
            settings: options.restrictSettings(
              admissionSettings ?? nativeMemoryOptions.settings,
            ),
          }
        : {}),
      outputFormat: {
        type: 'json_schema',
        schema: options.schema,
      },
      ...(resumeSessionId && !read ? { resume: resumeSessionId } : {}),
      ...(options.ephemeralSession ? { persistSession: false } : {}),
      ...(read ? connectorReadQueryOptions(read) : {}),
    }),
  });

  const usage: HelperUsage = {};
  let structuredToolInput: unknown;
  let pendingErrorMessage: string | undefined;
  let initStatus: ConnectorReadInitStatus | null = null;
  for await (const sdkEvent of queryResult) {
    const event: unknown = sdkEvent;
    captureEvent(event);
    if (read) {
      read.onEvent(event);
      if (initStatus !== 'ready') {
        initStatus = connectorReadInitStatus(event, read.tool);
        if (initStatus !== null && initStatus !== 'ready') {
          abortController?.abort();
          throw new ConnectorReadUnavailableError(initStatus);
        }
      }
    } else {
      await options.transcriptObserver?.appendEvent(event);
      const eventSessionId = readClaudeRetrySessionId(event);
      if (eventSessionId) {
        rememberSessionId(eventSessionId);
        await options.transcriptObserver?.markSessionId?.(eventSessionId);
      }
    }
    const eventRecord = toRecord(event);
    if (eventRecord?.type === 'result') {
      captureClaudeUsage(usage, event);
    }

    const readEnded =
      read !== undefined &&
      eventRecord?.type === 'result' &&
      eventRecord.subtype === 'error_max_turns';
    const streamError = readEnded ? undefined : formatClaudeStreamError(event);
    const errorMessage =
      streamError && read ? CONNECTOR_READ_FAILED_MESSAGE : streamError;
    if (errorMessage) {
      if (eventRecord?.type === 'result') {
        throw new StructuredHelperQueryError(errorMessage, usage);
      }
      pendingErrorMessage ??= errorMessage;
      continue;
    }
    if (eventRecord?.type === 'result' && pendingErrorMessage) {
      throw new StructuredHelperQueryError(pendingErrorMessage, usage);
    }

    const latestStructuredToolInput = extractStructuredToolInput(event);
    if (latestStructuredToolInput !== undefined) {
      structuredToolInput = latestStructuredToolInput;
    }

    if (eventRecord?.type !== 'result') {
      continue;
    }

    const structuredOutput = eventRecord.structured_output;
    const output = structuredOutput ?? structuredToolInput;
    if (options.isResult(output)) {
      return { value: output, usage };
    }

    const rawResult = readStringField(eventRecord, 'result') ?? '';
    if (rawResult.length > 0) {
      const parsed = parseStructuredJsonResult(rawResult);
      if (options.isResult(parsed)) {
        return { value: parsed, usage };
      }
    }
  }

  if (pendingErrorMessage) {
    throw new StructuredHelperQueryError(pendingErrorMessage, usage);
  }
  if (read && initStatus !== 'ready')
    throw new ConnectorReadUnavailableError('no_init');
  return { value: null, usage };
}

export const HELPER_CANNOT_ASK_FOR_APPROVAL =
  "This step can't have its tool calls checked, so Claude didn't start. Open the desktop app, then run the workflow again.";

export async function runClaudeStructuredHelperQuery<T>(
  options: ClaudeStructuredHelperQueryOptions<T>,
): Promise<ClaudeStructuredHelperQueryResult<T>> {
  if (getBrandEnv(process.env, TOOL_APPROVALS_ENV) !== undefined)
    throw new StructuredHelperQueryError(HELPER_CANNOT_ASK_FOR_APPROVAL, {});
  if (options.connectorRead) {
    assertConnectorRead(options.connectorRead);
    try {
      return await runClaudeStructuredHelperQueryAttempt(
        options,
        () => undefined,
        undefined,
        () => undefined,
        undefined,
      );
    } catch (error) {
      if (
        error instanceof ConnectorReadUnavailableError ||
        error instanceof StructuredHelperQueryError
      )
        throw error;
      const signal = options.abortController?.signal;
      if (signal?.aborted)
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException('This operation was aborted', 'AbortError');
      throw new StructuredHelperQueryError(CONNECTOR_READ_FAILED_MESSAGE, {});
    }
  }
  let resumeSessionId: string | undefined;
  await options.transcriptObserver?.markAttempt?.(1);
  return runWithTransientAgentRetry({
    waitForQuotaRecovery: options.waitForQuotaRecovery,
    provider: options.provider,
    model: options.model,
    signal: options.abortController?.signal,
    runAttempt: async (captureEvent) => {
      const sessionId = resumeSessionId;
      const launch = await options.admitDisplacedLaunch?.(sessionId);
      try {
        return await runClaudeStructuredHelperQueryAttempt(
          options,
          captureEvent,
          sessionId,
          (nextSessionId) => {
            if (!options.ephemeralSession) resumeSessionId = nextSessionId;
          },
          launch,
        );
      } finally {
        launch?.dispose();
      }
    },
    onRetry: async (notice) => {
      await options.onTransientRetry?.(notice);
      await options.transcriptObserver?.markAttempt?.(notice.nextAttempt);
    },
  });
}
