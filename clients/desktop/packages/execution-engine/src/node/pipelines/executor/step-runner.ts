import {
  addAgentEnvironmentSecrets,
  readLaunchSecretValues,
  secretRedactionValues,
  type PipelineLaunchSecrets,
} from './launch-secrets';
import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';
import { PipelineCreditsRefusalError } from '@canopy/execution-engine/pipelines/credits-refusal';
import { executionBotModeBlock } from '../../../pipelines/bot-mode-block';
import { botModeStepOfAction, effectiveRunsUsing } from './bot-mode-step-kinds';
import {
  authorBotModeOrigins,
  parseBotModeOrigins,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { parseSendAgentMessageInputs } from '@canopy/execution-engine/pipelines/host-send-agent-message';
import type { PipelineAgentModelConfig } from '@canopy/execution-engine/types/pipeline';
import { resolvePipelineAgentAliasRoute } from '@canopy/pipeline-interop/agent-alias-model';
import { isSelectableAgentOverrideModel } from '@canopy/execution-engine/model-catalog';
import { parseAgentRouteModelId } from '@canopy/protocol/agents';
import { backgroundExecutionDeniedMessage } from '@canopy/execution-engine/lib/automation-context-copy';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import {
  claudeChildHome,
  effectiveClaudeConfigDir,
  isSameClaudePath,
  type ClaudeModAdmissionLaunch,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  ChildPipelineAuthorization,
  ResolvedChildPipeline,
} from './child-pipeline-resolver';
import {
  isNativeOnlyHarness,
  requireHeadlessHarness,
} from '@canopy/execution-engine/model-harnesses';
import type { ModelHarnessInvocation } from '@canopy/execution-engine/types/model-harnesses';
import {
  isShutdownSignal,
  readShutdownAgentMetadata,
} from '@canopy/execution-engine/node/pipelines/executor/shutdown-recovery';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { getStepLogFilePath, sanitizePathSegment } from './step-log-path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { resolveAnthropicMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { stepTimedOutMessage } from '@canopy/execution-engine/node/pipelines/step-timeout';
import {
  redactSecrets,
  redactSerializedJsonLine,
} from '@canopy/execution-engine/lib/redaction';
import {
  redactNormalizedPreservingFormat as redactWorkerSecretValues,
  redactNormalizedStructuredValue as redactWorkerStructuredValue,
} from '../../../builtin-actions/agent-prompt/logic';
import {
  appendUserOverallPreferencesBlock,
  buildPipelineGlobalInstructionsBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import { killChildProcessGroup } from '@canopy/execution-engine/node/lib/process-kill';
import { getPipelineExecutionPluginRuntimeDir } from '@canopy/execution-engine/node/lib/paths';
import { resolvePlugins } from '../../plugins/plugin-resolver';
import { fillStandaloneMcpValues } from '../../plugins/standalone-mcp-values';
import {
  DisplacedClaudeLaunchRefusedError,
  type DisplacedClaudeAgentActionRoute,
  type DisplacedClaudeLaunchEnv,
  type DisplacedClaudeStepLaunch,
} from '../../lib/displaced-claude-launch';
import { validatePauseInputRequest } from '@canopy/execution-engine/pipelines/pause-input-validation';
import { executionContextSatisfies } from '@canopy/execution-engine/pipelines/scope';
import {
  brandEnvCandidates,
  brandEnvName,
  getBrandEnv,
  setBrandEnv,
} from '@canopy/execution-engine/brand/env';
import {
  agentStepVariableRefusal,
  findVariableThatSteersClaude,
} from '../agent-step-variables';
import { TOOL_APPROVALS_ENV } from '@canopy/execution-engine/builtin-actions/agent-prompt/tool-approvals';
import { BRAND } from '@canopy/brand/current';
import {
  getBundledBinDir,
  getBundledClaudeBinaryPath,
  getBundledCodexBinaryPath,
  getBundledRtkBinaryPath,
  getBundledRgBinaryPath,
  getEnhancedEnv,
  getLoginShellPath,
  getRtkManagedEnv,
} from '@canopy/execution-engine/node/pipelines/config-paths';
import { resolveChildCwd, resolveStepCwd } from './child-folder';
import { resolveChildPipeline } from './child-pipeline-resolver';
import { hostArtifactsDir, runHostAction } from './host-action-runner';
import { buildPipelineHostIdempotencyKey } from '@canopy/execution-engine/pipelines/host-actions';
import {
  ACCOUNT_PROXY_ROUTED_OUTPUT_KEY,
  AI_CREDITS_ROUTED_OUTPUT_KEY,
  MODEL_GATEWAY_ROUTED_OUTPUT_KEY,
} from '@canopy/execution-engine/pipelines/step-billing-route';
import {
  resolveActionRuntime,
  type ResolvedActionRuntime,
} from '../action-resolver';
import {
  getExecutionCheckoutRoot,
  inferExecutionScope,
  resolvePipelineTarget,
} from './pipeline-target-resolver';
import type {
  Pipeline,
  PipelineExecutionScope,
  PipelineLaunchPlace,
  PipelineModelAlias,
  PipelineModelAliasDefaults,
  PipelineModelAliasPreference,
  PipelineTriggerType,
  PipelineStatusReason,
  PipelinePauseResponse,
  ActionStepProgress,
  AgentRecoveryCheckpoint,
  ResolvedPipelineExecutionTarget,
  PipelinePackageCapabilityOverlay,
} from '@canopy/execution-engine/types/pipeline';
import type { AgentActionFailureMetadata } from '@canopy/execution-engine/agent-failures';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import { untilCallAborted } from '@canopy/core-runtime/runtime/until-call-aborted';
import { hasSensitiveEnvSuffix } from '@canopy/core-runtime/user-environment';
import { BASE_BRANCH_MANAGED_ENV_KEYS } from '@canopy/execution-engine/pipelines/base-branch-env';
import {
  buildExpressionAssets,
  buildExpressionContext,
  cascadeEnv,
  inputsToEnv,
  parseOutputFile,
  type ExpressionCanopyContext,
  type ExpressionJobState,
} from './execution-context';
import {
  buildCondenserModelRequest,
  buildRouterModelRequest,
  condenserUsesModel,
  DEFAULT_CONDENSER_SCHEMA_TEXT,
  HOST_HELPER_BATCH_ACTIONS,
  HOST_HELPER_MODEL_ACTIONS,
  HOST_HELPER_MODEL_RESULT_ENV,
  HOST_HELPER_PREPARE_ENV,
  HOST_HELPER_RESULTS_ENV,
  parseHostHelperBatchRequests,
  parseHostHelperPreparedTargets,
  parseCondenseMaxChars,
  parseCondenseStrategy,
  parseRouterRoutes,
} from '@canopy/execution-engine/builtin-actions/_lib/host-helper-model';
import { evaluateCondition } from './expression-evaluator';
import { interpolateNormalizedStep } from './step-interpolation';
import {
  childStepInputReader,
  type ChildTextReader,
  interpolateKeptText,
} from '../../../pipelines/inline-child-workflow';
import { buildModelRegistrySnapshot } from '@canopy/execution-engine/node/pipelines/executor/model-registry-snapshot';
import {
  normalizePipeline,
  resolvePipelineModelAlias,
} from '@canopy/execution-engine/node/pipelines/executor/normalize-pipeline';
import {
  DEFAULT_CLAUDE_MODEL,
  getConfiguredSupportedThinkingLevelsMap,
  getExecutionHarnessForModel,
  getModelSource,
  getEffectiveSupportedThinkingLevelsForModel,
  getProviderForModel,
  resolveModelAlias,
} from '@canopy/execution-engine/model-catalog';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { mcpHttpAuthTargetKey } from '@canopy/execution-engine/lib/mcp-http-auth';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  readCodexSpeedRecord,
  mergeAgentModelConfig,
} from '@canopy/execution-engine/lib/codex-speed';
import type {
  AgentModelConfig,
  ChatTabPluginSelections,
} from '@canopy/execution-engine/execution-types';
import type { AgentProviderType } from '@canopy/agent-transcript';
import type { ModelHarness } from '@canopy/execution-engine/types/model-harnesses';
import type { UsageInitiationSource } from '@canopy/execution-engine/types/observability';
import { AGENT_MODEL_PREFIX } from '@canopy/execution-engine/types/agent-models';
import type {
  ExecutionHandle,
  AgentPromptWorkerPermission,
  ClaudeModAdmissionContext,
  CodexPromptRunner,
  CodexPromptRunnerRequest,
  CodexPromptRunnerResult,
  ExecutionEvent,
  ExecutionState,
  ExecutionRuntime,
  NormalizedStep,
  PauseInputRequest,
  PipelineAgentModelAliasResolution,
  PipelineAiCreditsRoutingContext,
  PipelineAiCreditsRoutingOverride,
  PipelineBotModeStepAdmission,
  DelegatedChildPipelineRequest,
  PipelineHostActionResult,
  PipelineLedgerAttempt,
  PipelineAgentStep,
  PipelineLedgerSubprocessTools,
  PipelineModelPolicyScope,
  PipelineStepNotification,
  ReportOutputs,
  SpawnedProcessResult as CompletedProcessResult,
  SpawnedProcessRunOptions,
  SpawnedProcessSpec as ProcessSpec,
  StepPostProcessContext,
  StepOutputEvent,
  StepOutputLogPosition,
  StepResult,
} from './types';
import { ExecutionRunChangedError } from './run-claim';
import {
  commitWholeStepLog,
  invalidateStepLogGeneration,
  openAppendingStepLogCursor,
  resetStepLogForPositionedWriter,
  type StepLogPositionCursor,
} from '@canopy/execution-engine/node/pipelines/executor/step-log-positions';
import {
  applyPlanPromptRequirement,
  parseMaxTurns,
  parseBooleanInput,
  parsePermissionPreset,
  parseSettingSources,
  parseStructuredSchema,
  parseThinkingEffort,
  READ_ONLY_TOOLS,
  redactNormalizedText,
  resolvePrompt,
  validateStructuredOutputInputs,
  type PermissionPreset,
} from '../../../builtin-actions/agent-prompt/logic';
import type {
  LogFormatHint,
  PipelineAgentChatAddress,
  PipelineAssetExecutionContext,
  PipelineExecutionInitiator,
  PipelineScalar,
  ResolvedPipelinePluginCollectionSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import { resolveClaudeCompatibleInvocation as resolveSharedClaudeCompatibleInvocation } from '@canopy/execution-engine/node/ollama/claude-compatible';
import { findExecutableOnPath } from '@canopy/execution-engine/node/lib/path-lookup';
import {
  buildCmdCommandLine,
  wrapWindowsCommandShim,
} from '@canopy/execution-engine/node/lib/windows-process';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';
import { sanitizeCodexSpawnEnvironment } from '../../codex-runtime/profile';
import {
  SecretValueRedactor,
  type RecordStoreFactory,
} from './spawned-process';
import { SurrogatePairGuard } from '@canopy/execution-engine/node/pipelines/executor/surrogate-safe-text';
import { trackLateStorageCleanup } from '@canopy/execution-engine/node/pipelines/executor/record-store';
import {
  appendPipelineLedgerInstructions,
  openPipelineLedgerAttempt,
  pipelineLedgerAttemptIdentity,
  pipelineLedgerAttemptOutcome,
  resolvePipelineLedgerAgent,
  resolvePipelineLedgerTarget,
} from './pipeline-ledger';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { ACTION_CANNOT_CONTINUE, openActionProgress } from './action-progress';
import { actionLogStepId, hostStepIdOf, type EarlierStep } from './action-use';
import type { PipelineStepCapacitySlot } from './capacity-gate';
import { childEnvironment, refuseChildOfSecretRun } from './child-environment';
import {
  CHILD_KEPT_CHANGING,
  childPauseReasons,
  decideSavedChild,
  waitingStep,
  type SavedChildDecision,
  type SavedChildResume,
  savedChildPlace,
} from './child-resume';
import { MAX_NESTED_STEP_DEPTH } from './nesting-limit';
import {
  pairedSessionRefusal,
  resumesAgentSession,
} from './paired-run-session';
import {
  executionFailureCode,
  isExecutionFailureCode,
  isExecutionFailureOrigin,
  isRunStateSaveError,
  reportExecutionEngineError,
} from './execution-failure';

export { getStepLogFilePath };

const FORCE_KILL_DELAY_MS = 5_000;
const DEFAULT_AGENT_TERMINAL_RESULT_GRACE_MS = 30_000;
const DEFAULT_AGENT_SETTING_SOURCES: readonly SettingSource[] = [
  'user',
  'project',
  'local',
];
export const PIPELINE_OUTPUT_ENV_KEY = 'PIPELINE_OUTPUT';
export const PIPELINE_JOB_RESTART_OUTPUT_KEY = 'PIPELINE_JOB_RESTART';
export const PAUSE_OUTPUT_KEYS = brandEnvCandidates('PAUSE');
export const INPUT_REQUEST_OUTPUT_KEYS = brandEnvCandidates('INPUT_REQUEST');
export const JOB_RESTART_OUTPUT_KEYS = [
  PIPELINE_JOB_RESTART_OUTPUT_KEY,
  ...brandEnvCandidates('JOB_RESTART'),
];
export const REPORT_OUTPUT_KEYS = brandEnvCandidates('OUTPUT_REPORT');
export const REPORT_JSON_OUTPUT_KEYS = brandEnvCandidates('OUTPUT_REPORT_JSON');
export const NOTIFICATION_OUTPUT_KEYS = brandEnvCandidates('NOTIFICATION');
export const PAUSE_OUTPUT_KEY = PAUSE_OUTPUT_KEYS[0] ?? brandEnvName('PAUSE');
export const INPUT_REQUEST_OUTPUT_KEY =
  INPUT_REQUEST_OUTPUT_KEYS[0] ?? brandEnvName('INPUT_REQUEST');
export const JOB_RESTART_OUTPUT_KEY = PIPELINE_JOB_RESTART_OUTPUT_KEY;
export const REPORT_OUTPUT_KEY =
  REPORT_OUTPUT_KEYS[0] ?? brandEnvName('OUTPUT_REPORT');
export const REPORT_JSON_OUTPUT_KEY =
  REPORT_JSON_OUTPUT_KEYS[0] ?? brandEnvName('OUTPUT_REPORT_JSON');

const EXECUTOR_MANAGED_ENV_KEYS = new Set<string>([
  ...BASE_BRANCH_MANAGED_ENV_KEYS,
  ...brandEnvCandidates('PIPELINE_AGENT_HARNESS'),
]);

export {
  ACCOUNT_PROXY_ROUTED_OUTPUT_KEY,
  AI_CREDITS_ROUTED_OUTPUT_KEY,
  MODEL_GATEWAY_ROUTED_OUTPUT_KEY,
};
export const ACCOUNT_PROXY_SESSION_OUTPUT_KEY = 'canopy_account_proxy_session';

function accountProxyRouteOutputs(
  routeSessionId: string | undefined,
): Record<string, string> {
  return {
    [ACCOUNT_PROXY_ROUTED_OUTPUT_KEY]: 'true',
    ...(routeSessionId
      ? { [ACCOUNT_PROXY_SESSION_OUTPUT_KEY]: routeSessionId }
      : {}),
  };
}

export function stepRequestedPause(outputs: Record<string, string>): boolean {
  const value = firstOutputValue(outputs, PAUSE_OUTPUT_KEYS)
    ?.trim()
    .toLowerCase();
  return value === 'true' || value === '1';
}

export function stepRequestedRestart(outputs: Record<string, string>): boolean {
  const value = firstOutputValue(outputs, JOB_RESTART_OUTPUT_KEYS)
    ?.trim()
    .toLowerCase();
  return value === 'true' || value === '1';
}

export function extractReportOutputs(
  outputs: Record<string, string>,
): ReportOutputs | undefined {
  const reportOutputs: ReportOutputs = {};

  const reportFile = firstOutputValue(outputs, REPORT_OUTPUT_KEYS);
  const reportJsonFile = firstOutputValue(outputs, REPORT_JSON_OUTPUT_KEYS);

  if (reportFile) {
    reportOutputs.report_file = reportFile;
  }

  if (reportJsonFile) {
    reportOutputs.report_json_file = reportJsonFile;
  }

  if (!reportOutputs.report_file && !reportOutputs.report_json_file) {
    return undefined;
  }

  return reportOutputs;
}

export function extractInputRequest(
  outputs: Record<string, string>,
): { request: PauseInputRequest } | { error: string } | undefined {
  const raw = firstOutputValue(outputs, INPUT_REQUEST_OUTPUT_KEYS);
  if (!raw) {
    return undefined;
  }

  try {
    const request = validatePauseInputRequest(JSON.parse(raw));
    return request
      ? { request }
      : { error: 'request-input metadata failed validation' };
  } catch {
    return { error: 'request-input metadata is not valid JSON' };
  }
}

function isNotificationRecord(
  value: unknown,
): value is PipelineStepNotification {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof Reflect.get(value, 'title') === 'string' &&
    typeof Reflect.get(value, 'body') === 'string'
  );
}

export function extractNotificationOutputs(
  outputs: Record<string, string>,
):
  | { notifications: PipelineStepNotification[] }
  | { error: string }
  | undefined {
  const raw = firstOutputValue(outputs, NOTIFICATION_OUTPUT_KEYS);
  if (!raw) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isNotificationRecord(parsed)) {
      return { error: 'notification metadata failed validation' };
    }
    return {
      notifications: [
        {
          title: parsed.title,
          body: parsed.body,
        },
      ],
    };
  } catch {
    return { error: 'notification metadata is not valid JSON' };
  }
}

export function sanitizeReportOutputKeys(
  outputs: Record<string, string>,
): Record<string, string> {
  return sanitizeOutputKeys(outputs, [
    ...REPORT_OUTPUT_KEYS,
    ...REPORT_JSON_OUTPUT_KEYS,
  ]);
}

export function sanitizeRestartOutputKeys(
  outputs: Record<string, string>,
): Record<string, string> {
  return sanitizeOutputKeys(outputs, JOB_RESTART_OUTPUT_KEYS);
}

export function sanitizeNotificationOutputKeys(
  outputs: Record<string, string>,
): Record<string, string> {
  return sanitizeOutputKeys(outputs, NOTIFICATION_OUTPUT_KEYS);
}

function firstOutputValue(
  outputs: Record<string, string>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = outputs[key];
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function sanitizeOutputKeys(
  outputs: Record<string, string>,
  keys: string[],
): Record<string, string> {
  const sanitized = { ...outputs };
  for (const key of keys) {
    delete sanitized[key];
  }
  return sanitized;
}

const AGENT_FAILURE_OUTPUT_KEYS = [
  'agent_failure_metadata_file',
  'agent_failure_transcript_file',
];
const RECOVERABLE_REASON_KINDS = new Set([
  'provider_authentication_required',
  'provider_usage_limit',
  'provider_temporarily_unavailable',
]);
const RECOVERABLE_REASON_CODES = new Set([
  'authentication_failed',
  'unauthorized',
  'oauth_organization_forbidden',
  'http_401',
  'rate_limit',
  'usage_limit_exceeded',
  'credits_depleted',
  'http_429',
  'model_capacity',
  'server_overloaded',
  'internal_server_error',
  'http_5xx',
  'connection_failed',
  'stream_disconnected',
  'provider_timeout',
]);

function sanitizeAgentFailureOutputKeys(
  outputs: Record<string, string>,
): Record<string, string> {
  return sanitizeOutputKeys(outputs, AGENT_FAILURE_OUTPUT_KEYS);
}

export function sanitizePauseControlOutputKeys(
  outputs: Record<string, string>,
): Record<string, string> {
  return sanitizeOutputKeys(outputs, [
    ...PAUSE_OUTPUT_KEYS,
    ...INPUT_REQUEST_OUTPUT_KEYS,
  ]);
}

function buildBrandManagedEnv(
  values: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [suffix, value] of Object.entries(values)) {
    setBrandEnv(env, suffix, value);
  }
  return env;
}

function deleteEnvNamesAnyCase(
  env: Record<string, string | undefined>,
  names: readonly string[],
): void {
  const wanted = new Set(names.map((name) => name.toUpperCase()));
  for (const key of Object.keys(env)) {
    if (wanted.has((key.split('=')[0] ?? key).toUpperCase())) delete env[key];
  }
}

function pinnedHostEnvValue(
  host: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const key =
    host[name] === undefined && hostOperatingSystem() === 'win32'
      ? Object.keys(host).find((candidate) => candidate.toUpperCase() === name)
      : name;
  return key === undefined ? undefined : host[key];
}

function displacedActionEnv(
  launch: DisplacedClaudeLaunchEnv,
  host: Readonly<Record<string, string>>,
): Record<string, string> {
  const env = { ...launch.env };
  const names = ['NODE_OPTIONS', 'NODE_PATH', 'CLAUDE_CODE_EXECUTABLE'];
  deleteEnvNamesAnyCase(env, names);
  for (const name of names) {
    const value = pinnedHostEnvValue(host, name);
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...buildBrandManagedEnv(buildModelRegistrySnapshot()) };
}

function displacedAgentInputs(
  inputs: Readonly<Record<string, string>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [
    'model',
    'prompt',
    'prompt_file',
    'system_prompt',
    'setting_sources',
    'thinking_effort',
    'fast_mode',
    'permission_preset',
    'persist_session',
    'structured_output_schema',
    'max_turns',
    'session_id',
  ]) {
    if (inputs[name] !== undefined) result[name] = inputs[name];
  }
  return result;
}

function applyDisplacedStepHostEnv(
  env: Record<string, string>,
  launch: DisplacedClaudeStepLaunch,
  extra: { secretEnv: Readonly<Record<string, string>> },
): void {
  deleteEnvNamesAnyCase(env, [
    ...brandEnvCandidates('PREF_LOCAL_MEMORY_ENABLED'),
    ...brandEnvCandidates('PREF_GLOBAL_INSTRUCTIONS_PIPELINES'),
    ...Object.keys(extra.secretEnv),
  ]);
  setBrandEnv(
    env,
    'PREF_LOCAL_MEMORY_ENABLED',
    launch.hostPreferences.localMemoryEnabled ? '1' : '0',
  );
  if (launch.hostPreferences.pipelinesGlobalInstructions !== undefined) {
    setBrandEnv(
      env,
      'PREF_GLOBAL_INSTRUCTIONS_PIPELINES',
      launch.hostPreferences.pipelinesGlobalInstructions,
    );
  }
  Object.assign(env, extra.secretEnv);
}

export { DisplacedClaudeLaunchRefusedError };

function buildStepManagedEnv(
  values: Record<string, string>,
): Record<string, string> {
  const env = buildBrandManagedEnv(values);
  const outputFile = values.OUTPUT;
  if (outputFile !== undefined) {
    env[PIPELINE_OUTPUT_ENV_KEY] = outputFile;
  }
  return env;
}

export function buildBundledBinaryEnv(): Record<string, string> {
  const values: Record<string, string> = {
    CLAUDE_BINARY_PATH: getBundledClaudeBinaryPath(),
    CODEX_BINARY_PATH: getBundledCodexBinaryPath(),
    RG_BINARY_PATH: getBundledRgBinaryPath(),
    RTK_BINARY_PATH: getBundledRtkBinaryPath(),
  };
  return buildBrandManagedEnv(values);
}

function buildExecutionMetadataEnv(
  options: RunStepOptions,
): Record<string, string> {
  return buildBrandManagedEnv({
    EXECUTION_ID: options.executionId,
    PIPELINE_ID: options.pipelineId ?? '',
    PROJECT_ID: options.canopy?.project_id || options.projectId || '',
    EVENT_NAME: options.canopy?.event_name ?? '',
    ...buildPipelineAssetEnvValues(options.pipelineAssets),
  });
}

export function buildPipelineAssetEnvValues(
  pipelineAssets: PipelineAssetExecutionContext | undefined,
): Record<string, string> {
  if (!pipelineAssets) return {};
  const values: Record<string, string> = {};
  for (const [id, assetPath] of Object.entries(pipelineAssets.asset_paths)) {
    values[`ASSET_${id.toUpperCase()}`] = assetPath;
  }
  if (pipelineAssets.assets_dir !== undefined) {
    values.ASSETS_DIR = pipelineAssets.assets_dir;
  }
  if (pipelineAssets.pipeline_data_dir !== undefined) {
    values.PIPELINE_DATA_DIR = pipelineAssets.pipeline_data_dir;
  }
  return values;
}

export function getSecretValues(
  secretEnv: Record<string, string> | undefined,
): string[] {
  return secretRedactionValues(Object.values(secretEnv ?? {}));
}

function runSecretValues(
  options: Pick<RunStepOptions, 'secretEnv' | 'launchSecrets'>,
): string[] {
  return [
    ...getSecretValues(options.secretEnv),
    ...options.launchSecrets.values,
  ];
}

async function hostAgentSecretValues(
  options: RunStepOptions,
): Promise<string[]> {
  await addAgentEnvironmentSecrets(
    options.runtime,
    options.launchSecrets,
    options.projectId,
    getSecretValues(options.secretEnv),
  );
  return runSecretValues(options);
}

const CLAUDE_MOCK_PASSTHROUGH_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
] as const;

export function applyClaudeMockPipelineEnv(
  safe: Record<string, string>,
  sourceEnv: Record<string, string | undefined>,
): Record<string, string> {
  if (!sourceEnv.ANTHROPIC_BASE_URL?.trim()) {
    return safe;
  }
  for (const key of CLAUDE_MOCK_PASSTHROUGH_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      safe[key] = value;
    }
  }
  return safe;
}

export function isInheritedSensitiveEnv(
  key: string,
  value: string,
  inherited: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return inherited[key] === value && hasSensitiveEnvSuffix(key);
}

function buildSafeProcessEnv(
  source?: Readonly<Record<string, string>>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(
    source ??
      getEnhancedEnv({ environment: false, includeCanopySecrets: false }),
  )) {
    if (value === undefined) continue;
    if (EXECUTOR_MANAGED_ENV_KEYS.has(key)) {
      continue;
    }
    if (isInheritedSensitiveEnv(key, value)) continue;
    safe[key] = value;
  }
  for (const [key, value] of Object.entries(buildModelRegistrySnapshot()))
    setBrandEnv(safe, key, value);
  if (source?.PATH !== undefined) {
    safe.PATH = source.PATH;
  } else {
    const loginPath = getLoginShellPath();
    safe.PATH = loginPath;
    const binDir = getBundledBinDir();
    if (binDir) {
      safe.PATH = loginPath ? `${binDir}${path.delimiter}${loginPath}` : binDir;
    }
  }
  const mockEnvOverride = resolveAnthropicMockEnvOverride();
  if (mockEnvOverride) {
    applyClaudeMockPipelineEnv(safe, mockEnvOverride);
  }
  return safe;
}

function getNodeProcessSpec(
  args: string[],
  override?: ExecutionRuntime['nodeProcess'],
): ProcessSpec {
  if (override) {
    return {
      command: override.command,
      args,
      ...(override.env ? { env: { ...override.env } } : {}),
    };
  }
  if (process.versions.electron) {
    throw new Error(
      'Desktop Node steps require an explicit bundled Node runtime.',
    );
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sea = require('node:sea') as { isSea: () => boolean };
    if (sea.isSea()) {
      return {
        command: 'node',
        args,
      };
    }
  } catch {}

  return {
    command: process.execPath,
    args,
  };
}

export interface RunStepOptions {
  executionId: string;
  jobId: string;
  jobName?: string;
  step: NormalizedStep;
  readChildInput: ChildTextReader;
  cwd: string;
  env: Record<string, string>;
  pipelineFileDir?: string;
  pipelineSource?: { cwd: string; filePath: string };
  inlinePipelineResource?: ResourceContextInput['resource'];
  secretEnv?: Record<string, string>;
  launchSecrets: PipelineLaunchSecrets;
  runtime: ExecutionRuntime;
  repoPath?: string;
  executionCheckoutRoot?: string | null;
  scope?: PipelineExecutionScope;
  target?: ResolvedPipelineExecutionTarget;
  modelConfig?: AgentModelConfig;
  signal: AbortSignal;
  parentStepId?: string;
  actionPath?: string;
  earlierSteps?: readonly EarlierStep[];
  depth?: number;
  attempt?: number;
  iteration?: number;
  recovery?: number;
  recoveryCheckpoint?: AgentRecoveryCheckpoint;
  childId?: string;
  resumeChildExecutionId?: string;
  resumeChildReasonIds?: string[];
  resumeChildPauseResponses?: PipelinePauseResponse[];
  actionProgress?: ActionStepProgress;
  keepEarlierSteps?: () => Promise<void>;
  jobContext?: ExpressionJobState;
  canopy?: ExpressionCanopyContext;
  pipelineAssets?: PipelineAssetExecutionContext;
  onStepOutput?: (event: StepOutputEvent) => void;
  onEvent?: (event: ExecutionEvent) => void;
  projectId?: string;
  worktreeId?: string;
  initiationSource?: UsageInitiationSource;
  initiator?: PipelineExecutionInitiator;
  agentOrigin?: PipelineAgentChatAddress;
  botModeOrigins?: StoredBotModeOrigins;
  executionContext?: string;
  childPipelineAuthorizations?: readonly ChildPipelineAuthorization[];
  allowUnverifiedForegroundChildren?: boolean;
  agentTerminalMode?: boolean;
  claudeWorkerStrictMcp?: boolean;
  pipelineId?: string;
  pipelineName?: string;
  planId?: string;
  resolvedPluginCollections?: Record<
    string,
    ResolvedPipelinePluginCollectionSnapshot
  >;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  onStepPostProcess?: (ctx: StepPostProcessContext) => void | Promise<void>;
  onLogMetadataResolved?: (metadata: StepLogMetadata) => Promise<void>;
  onProcessStart?: () => void;
  capacitySlot?: PipelineStepCapacitySlot;
  onRunningStepPatch?: (
    stepId: string,
    patch: Partial<StepResult>,
  ) => Promise<void>;
  pipelinePackageOverlay?: PipelinePackageCapabilityOverlay;
  logicalJobId?: string;
  ledgerAgentSessionId?: string;
  ledgerPredecessorAgentSessionId?: string;
}

type AgentTerminalResultStatus = 'success' | 'failure';

interface FinalizeProcessOptions {
  preserveForceKillTimer?: boolean;
}

export interface StepLogMetadata {
  log_format_hint?: LogFormatHint;
  agent_provider?: AgentProviderType;
  agent_harness?:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
  agent_model?: string;
  agent_runtime_model?: string;
  agent_model_config?: PipelineAgentModelConfig;
  model_alias?: string;
  model_alias_name?: string;
  model_alias_plugin_collection_ids?: string[];
}

const CLAUDE_ONLY_AGENT_ACTIONS = new Set([
  'builtin/agent-loop',
  'builtin/plan-with-review',
  'builtin/quality-gate',
  'builtin/router',
]);

const CODEX_NONE_PRESET_REFUSAL =
  'permission_preset "none" is not supported on the Codex harness because that runtime cannot disable native tools. Assign the model to the Claude harness or choose a different permission preset.';

const MODEL_AWARE_AGENT_ACTIONS = new Set([
  'builtin/agent-prompt',
  'builtin/agent-resume',
]);

const DIRECT_CLAUDE_PROVIDER_ACTIONS = new Set([
  'builtin/agent-loop',
  'builtin/plan-with-review',
  'builtin/quality-gate',
  'builtin/router',
  'builtin/condenser',
  'builtin/parallel-agents',
  'builtin/git-commit-push',
  'builtin/github-create-pr',
]);

const ACTIONS_WITH_OWN_OUTPUT_SCHEMA = new Set([
  'builtin/condenser',
  'builtin/plan-with-review',
  'builtin/quality-gate',
  'builtin/router',
]);

const AGENT_STEP_WITHOUT_APPROVALS =
  "Nothing can check this step's tool calls while the desktop app is closed, so the step didn't start. Open the desktop app, then run the workflow again.";

const answersInSchema = (
  uses: string | undefined,
  inputs: Readonly<Record<string, string>>,
): boolean =>
  ACTIONS_WITH_OWN_OUTPUT_SCHEMA.has(uses ?? '') ||
  Boolean(inputs.structured_output_schema?.trim());

const REVIEW_POSTING_ACTIONS = new Set([
  'builtin/github-publish-review',
  'builtin/github-post-review-comment',
]);

const GITHUB_TEXT_ACTIONS = new Set([
  'builtin/github-post-review-comment',
  'builtin/github-create-pr',
  'builtin/git-commit-push',
]);

const FANOUT_AGENT_ACTIONS = new Set(['builtin/parallel-agents']);

const AGENT_MODEL_SYNTHETIC_PLUGIN_COLLECTION_PREFIX =
  '__canopy_agent_model__:';

async function getTsxCommand(
  runtime: Pick<
    ExecutionRuntime,
    'nodeProcess' | 'tsxCli' | 'resolveNodeRuntime'
  >,
): Promise<ProcessSpec> {
  const { nodeProcess, tsxCli } =
    (await runtime.resolveNodeRuntime?.()) ?? runtime;
  if (tsxCli) return getNodeProcessSpec([tsxCli], nodeProcess);
  const localCli = findLocalNodeModuleFile(
    ['tsx', 'dist', 'cli.mjs'],
    [process.cwd(), __dirname],
  );

  if (localCli) {
    return getNodeProcessSpec([localCli], nodeProcess);
  }

  return {
    command: hostOperatingSystem() === 'win32' ? 'tsx.cmd' : 'tsx',
    args: [],
  };
}

function getAgentTerminalResultGraceMs(): number {
  const raw = getBrandEnv(process.env, 'AGENT_TERMINAL_RESULT_GRACE_MS');
  if (!raw) {
    return DEFAULT_AGENT_TERMINAL_RESULT_GRACE_MS;
  }

  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_AGENT_TERMINAL_RESULT_GRACE_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAgentTerminalResultLine(
  line: string,
): AgentTerminalResultStatus | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }

  if (!isRecord(parsed)) {
    return undefined;
  }

  if (parsed.type !== 'result') {
    return undefined;
  }

  const subtype =
    typeof parsed.subtype === 'string' ? parsed.subtype : undefined;
  if (subtype) {
    return subtype === 'success' ? 'success' : 'failure';
  }

  return parsed.is_error === false ? 'success' : 'failure';
}

function findLocalNodeModuleFile(
  relativeSegments: string[],
  startDirs: string[],
): string | undefined {
  const visited = new Set<string>();

  for (const startDir of startDirs) {
    let currentDir = path.resolve(startDir);
    while (!visited.has(currentDir)) {
      visited.add(currentDir);
      const candidate = path.join(
        currentDir,
        'node_modules',
        ...relativeSegments,
      );
      if (fs.existsSync(candidate)) {
        return candidate;
      }

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }
  }

  return undefined;
}

async function ensureLogFile(
  runtime: ExecutionRuntime,
  executionId: string,
  jobId: string,
  stepId: string,
  attempt = 0,
  iteration = 1,
  recovery = 0,
  childId?: string,
): Promise<string> {
  const logDir = path.join(runtime.executionsDir, executionId, 'logs');
  await fsp.mkdir(logDir, { recursive: true });
  const logFile = getStepLogFilePath(
    runtime,
    executionId,
    jobId,
    stepId,
    attempt,
    iteration,
    recovery,
    childId,
  );
  invalidateStepLogGeneration(logFile);
  await fsp.writeFile(logFile, '', 'utf8');
  return logFile;
}

async function readOutputMap(
  filePath: string,
): Promise<Record<string, string>> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return parseOutputFile(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function createProcessFiles(
  runtime: ExecutionRuntime,
  executionId: string,
  jobId: string,
  stepId: string,
): Promise<{ tempDir: string; outputFile: string; envFile: string }> {
  const tempDir = path.join(
    runtime.tempRootDir,
    sanitizePathSegment(executionId),
    sanitizePathSegment(jobId),
    `${sanitizePathSegment(stepId)}-${randomUUID()}`,
  );
  await fsp.mkdir(tempDir, { recursive: true });

  return {
    tempDir,
    outputFile: path.join(tempDir, `${BRAND.internalName}-output.txt`),
    envFile: path.join(tempDir, `${BRAND.internalName}-env.txt`),
  };
}

async function writeInlineScript(
  tempDir: string,
  shell: NormalizedStep['shell'],
  content: string,
): Promise<string> {
  const extension =
    shell === 'python'
      ? 'py'
      : shell === 'pwsh' || shell === 'powershell'
        ? 'ps1'
        : shell === 'cmd'
          ? 'cmd'
          : shell === 'tsx'
            ? 'ts'
            : shell === 'node'
              ? 'mjs'
              : 'sh';
  const scriptPath = path.join(tempDir, `inline-step.${extension}`);
  await fsp.writeFile(scriptPath, content, 'utf8');
  return scriptPath;
}

export function getPythonProcessSpec(scriptPath: string): ProcessSpec {
  if (hostOperatingSystem() === 'win32') {
    if (findExecutableOnPath('py.exe')) {
      return { command: 'py.exe', args: ['-3', scriptPath] };
    }
    return { command: 'python.exe', args: [scriptPath] };
  }

  return { command: 'python3', args: [scriptPath] };
}

export function getPowerShellProcessSpec(
  shell: 'pwsh' | 'powershell',
  scriptPath: string,
): ProcessSpec {
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
  ];

  if (hostOperatingSystem() === 'win32') {
    if (shell === 'pwsh') {
      const command = findExecutableOnPath('pwsh.exe');
      if (!command) {
        throw new Error(
          'Step requested shell: pwsh but PowerShell 7+ (pwsh.exe) is not on PATH.',
        );
      }
      return { command, args, scriptPath };
    }

    const command = findExecutableOnPath('powershell.exe') ?? 'powershell.exe';
    return { command, args, scriptPath };
  }

  const command = findExecutableOnPath(shell) ?? shell;
  return { command, args, scriptPath };
}

function getCmdProcessSpec(scriptPath: string): ProcessSpec {
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', buildCmdCommandLine(scriptPath)],
    scriptPath,
  };
}

async function buildRunProcessSpec(
  step: NormalizedStep,
  tempDir: string,
  runtime: Pick<
    ExecutionRuntime,
    'nodeProcess' | 'tsxCli' | 'resolveNodeRuntime'
  >,
): Promise<ProcessSpec> {
  if (!step.run) {
    throw new Error(`Step "${step.id}" is missing a run command`);
  }

  switch (step.shell) {
    case 'bash':
    case 'sh':
      return {
        command: step.shell,
        args: ['-c', step.run],
      };
    case 'python': {
      const scriptPath = await writeInlineScript(tempDir, step.shell, step.run);
      return {
        ...getPythonProcessSpec(scriptPath),
        scriptPath,
      };
    }
    case 'pwsh':
    case 'powershell': {
      const scriptPath = await writeInlineScript(tempDir, step.shell, step.run);
      return getPowerShellProcessSpec(step.shell, scriptPath);
    }
    case 'cmd': {
      const scriptPath = await writeInlineScript(tempDir, step.shell, step.run);
      return getCmdProcessSpec(scriptPath);
    }
    case 'node': {
      const scriptPath = await writeInlineScript(tempDir, step.shell, step.run);
      return {
        ...getNodeProcessSpec(
          [scriptPath],
          ((await runtime.resolveNodeRuntime?.()) ?? runtime).nodeProcess,
        ),
        scriptPath,
      };
    }
    case 'tsx': {
      const scriptPath = await writeInlineScript(tempDir, step.shell, step.run);
      const tsx = await getTsxCommand(runtime);
      return {
        ...tsx,
        args: [...tsx.args, scriptPath],
        scriptPath,
      };
    }
    default:
      throw new Error(`Unsupported shell "${String(step.shell)}"`);
  }
}

export function resolveActionInputs(
  action: ResolvedActionRuntime,
  step: Pick<NormalizedStep, 'uses' | 'with'>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const definitions = action.definition.inputs ?? {};
  const provided = step.with ?? {};

  for (const [name, input] of Object.entries(definitions)) {
    const value = provided[name] ?? input.default;
    if (value === undefined && input.required) {
      throw new Error(`Action input "${name}" is required for "${step.uses}"`);
    }
    if (value !== undefined) {
      result[name] = String(value);
    }
  }

  for (const [name, value] of Object.entries(provided)) {
    if (result[name] === undefined) {
      result[name] = String(value);
    }
  }

  return result;
}

function isPlainObject(
  value: unknown,
): value is Record<string, string | number | boolean | null> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseChildPipelineInputs(
  raw: string | undefined,
): Record<string, string> {
  if (!raw?.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('run-pipeline inputs must be valid JSON');
  }

  if (!isPlainObject(parsed)) {
    throw new Error('run-pipeline inputs must be a JSON object');
  }

  return Object.fromEntries(
    Object.entries(parsed).map(([key, value]) => {
      if (
        typeof value !== 'string' &&
        typeof value !== 'number' &&
        typeof value !== 'boolean'
      ) {
        throw new Error(
          'run-pipeline inputs must contain only string, number, or boolean values',
        );
      }
      return [key, String(value)];
    }),
  );
}

function buildNestedStepId(
  parentStepId: string,
  childJobId: string,
  childStepId: string,
): string {
  return `${parentStepId}/${childJobId}/${childStepId}`;
}

export function buildNestedPipelineOutputs(
  state: ExecutionState,
): Record<string, string> {
  const nestedOutputs = Object.fromEntries(
    Object.entries(state.jobs).map(([jobId, job]) => [
      jobId,
      job.outputs ?? {},
    ]),
  );
  const flattenedOutputs = Object.fromEntries(
    Object.entries(nestedOutputs).flatMap(([jobId, outputs]) =>
      Object.entries(outputs).map(([name, value]) => [
        `${jobId}.${name}`,
        value,
      ]),
    ),
  );

  const flattened: Record<string, string> = {
    status: state.status,
    outputs: JSON.stringify(nestedOutputs),
    ...flattenedOutputs,
  };

  if (state.report_outputs?.report_file) {
    flattened[REPORT_OUTPUT_KEY] = state.report_outputs.report_file;
  }

  if (state.report_outputs?.report_json_file) {
    flattened[REPORT_JSON_OUTPUT_KEY] = state.report_outputs.report_json_file;
  }

  return flattened;
}

function isPipelineTriggerType(value: string): value is PipelineTriggerType {
  return (
    value === 'dispatch' ||
    value === 'plan_ready' ||
    value === 'task_ready' ||
    value === 'workflow'
  );
}

function extractTriggerType(
  canopy: Pick<ExpressionCanopyContext, 'event_name'> | undefined,
): PipelineTriggerType | undefined {
  if (!canopy) {
    return undefined;
  }
  if (isPipelineTriggerType(canopy.event_name)) {
    return canopy.event_name;
  }
  return undefined;
}

export function resolveChildEventName(
  pipeline: Pipeline,
  canopy: Pick<ExpressionCanopyContext, 'event_name'> | undefined,
): PipelineTriggerType | undefined {
  const inheritedTrigger = extractTriggerType(canopy);
  const childTriggers = getTriggerTypes(pipeline.on);
  if (inheritedTrigger && childTriggers.includes(inheritedTrigger)) {
    return inheritedTrigger;
  }
  if (
    !childTriggers.includes('dispatch') &&
    childTriggers.includes('workflow')
  ) {
    return 'workflow';
  }
  return undefined;
}

const MAX_CHILD_RESUMES = 3;

type NestedStepOptions = RunStepOptions & {
  resolvedCwd: string;
  logFile: string;
  logMetadata: StepLogMetadata;
};

function childStepResult(
  childState: ExecutionState,
  options: NestedStepOptions,
  startedAt: string,
): StepResult {
  return createStepResult({
    ...options.logMetadata,
    status:
      childState.status === 'paused'
        ? 'paused'
        : childState.status === 'failure'
          ? 'failure'
          : childState.status === 'cancelled'
            ? 'cancelled'
            : 'success',
    conclusion:
      childState.status === 'paused'
        ? undefined
        : childState.status === 'failure'
          ? 'failure'
          : childState.status === 'cancelled'
            ? 'cancelled'
            : 'success',
    outcome:
      childState.status === 'paused'
        ? undefined
        : childState.status === 'failure'
          ? 'failure'
          : childState.status === 'cancelled'
            ? 'cancelled'
            : 'success',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    outputs: buildNestedPipelineOutputs(childState),
    dynamic_env: {},
    log_file: options.logFile,
    child_execution_id: childState.id,
    ...childInputPause(childState),
    pause_reasons: childPauseReasons(childState, options),
    error:
      childState.status === 'failure'
        ? 'Child workflow failed'
        : childState.status === 'cancelled'
          ? 'Child workflow cancelled'
          : undefined,
    bot_mode_block: executionBotModeBlock(childState),
  });
}

async function savedChildResult(
  decision: Exclude<SavedChildDecision, { kind: 'resume' }>,
  options: NestedStepOptions,
  startedAt: string,
): Promise<StepResult> {
  await fsp.appendFile(
    options.logFile,
    decision.kind === 'wait'
      ? `[run-pipeline] ${decision.request.message}\n`
      : `[run-pipeline] took over ${decision.child.id}, which is ${decision.child.status}\n`,
    'utf8',
  );
  if (decision.kind === 'outcome')
    return childStepResult(decision.child, options, startedAt);
  return {
    ...createStepResult({
      ...options.logMetadata,
      status: 'paused',
      started_at: startedAt,
      log_file: options.logFile,
    }),
    ...waitingStep(decision.request, options),
  };
}

function stoppedBeforeChildResume(
  options: NestedStepOptions,
  startedAt: string,
): StepResult {
  return createStepResult({
    ...options.logMetadata,
    status: 'cancelled',
    conclusion: 'cancelled',
    outcome: 'cancelled',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    log_file: options.logFile,
    child_execution_id: options.resumeChildExecutionId,
  });
}

async function runNestedPipelineAction(
  action: ResolvedActionRuntime,
  options: NestedStepOptions,
): Promise<StepResult> {
  const startedAt = new Date().toISOString();
  options.capacitySlot?.leave();
  const saved = await decideSavedChild(options);
  if (saved && saved.kind !== 'resume')
    return savedChildResult(saved, options, startedAt);
  const inputValues = resolveActionInputs(action, options.step);
  if (
    inputValues.cwd?.trim() &&
    options.step.target?.scope === 'directory' &&
    options.step.target.path?.trim()
  ) {
    throw new Error(
      'run-pipeline cannot define both with.cwd and target.path; use target.path',
    );
  }
  if (
    options.executionContext !== undefined &&
    parseWorkspaceContext(options.executionContext)?.kind === 'organization' &&
    options.childPipelineAuthorizations === undefined &&
    options.allowUnverifiedForegroundChildren !== true &&
    options.runtime.admitChildPipeline === undefined
  ) {
    throw new Error(backgroundExecutionDeniedMessage('unsupported-target'));
  }
  refuseChildOfSecretRun(options);
  const childInputs = parseChildPipelineInputs(
    options.readChildInput('inputs') ?? inputValues.inputs,
  );
  const getProjectPipelinesDirCandidates = (repoPath: string): string[] =>
    options.runtime.getProjectPipelinesDirCandidates?.(repoPath) ?? [
      options.runtime.getProjectPipelinesDir(repoPath),
    ];
  const parentRequest = {
    pipelineId: options.pipelineId,
    projectId: options.projectId,
    cwd: options.repoPath ?? options.resolvedCwd,
    pipelineFileDir: options.pipelineFileDir,
    ...(options.pipelineSource
      ? { pipelineSource: options.pipelineSource }
      : {}),
  };
  const parentResource =
    options.inlinePipelineResource ??
    (options.executionContext === undefined
      ? await options.runtime.resolvePipelineContextResource?.(parentRequest)
      : await options.runtime.resolvePipelineContextResource?.(
          parentRequest,
          options.executionContext,
        ));
  const { pipeline, pipelineId, pipelineFileDir, preferenceLocator, packaged } =
    await resolveChildPipeline({
      resolvePipelineResource:
        options.executionContext === undefined
          ? options.runtime.resolvePipelineResource
          : async (
              reference,
              parent,
              file,
            ): Promise<ResolvedChildPipeline | undefined> =>
              options.runtime.resolvePipelineResource?.(
                reference,
                parent,
                file,
                undefined,
                options.executionContext,
              ),
      parent: parentResource,
      ...(options.childPipelineAuthorizations === undefined
        ? {}
        : { authorizations: options.childPipelineAuthorizations }),
      pipelineRef: inputValues.pipeline,
      pipelineYaml:
        (inputValues.pipeline?.trim()
          ? undefined
          : options.readChildInput('pipeline_yaml')) ??
        inputValues.pipeline_yaml,
      cwd: options.resolvedCwd,
      pipelineFileDir: options.pipelineFileDir,
      repoPath: options.pipelineSource?.cwd ?? options.repoPath,
      getProjectPipelinesDirCandidates,
      packageOverlay: options.pipelinePackageOverlay,
    });
  const parentScope =
    options.scope ??
    inferExecutionScope({
      projectId: options.projectId,
      worktreeId: options.worktreeId,
    });
  const requestedTarget = options.step.target;
  const delegatedTarget: DelegatedChildPipelineRequest['target'] | null =
    requestedTarget?.scope === 'worktree'
      ? {
          scope: 'worktree',
          workspaceId: requestedTarget.workspace_id,
          worktreeId: requestedTarget.worktree.id,
        }
      : requestedTarget?.scope === 'directory' &&
          requestedTarget.path !== undefined
        ? { scope: 'directory', path: requestedTarget.path }
        : requestedTarget?.scope === 'global'
          ? { scope: 'global' }
          : null;
  if (
    delegatedTarget !== null &&
    options.runtime.delegateChildPipeline !== undefined
  ) {
    if (inputValues.cwd?.trim() && delegatedTarget.scope !== 'directory')
      throw new Error(
        `Step "${options.step.id}" can't use with.cwd with a ${delegatedTarget.scope} target in a cloud run; the child runs at its target's root.`,
      );
    const target =
      delegatedTarget.scope === 'directory'
        ? delegatedFolderTarget(options, delegatedTarget.path)
        : delegatedTarget;
    return runDelegatedChildPipeline(options, {
      delegate: options.runtime.delegateChildPipeline,
      pipeline,
      pipelineId,
      inputs: childInputs,
      target,
      startedAt,
    });
  }
  if (requestedTarget?.scope === 'worktree') {
    await options.runtime.pipelineOwnership?.authorizeTarget({
      executionContext: options.executionContext,
      initiator: options.initiator,
      target: {
        scope: 'worktree',
        workspace_id: requestedTarget.workspace_id,
        worktree_id: requestedTarget.worktree.id,
      },
    });
  }
  let resolvedTarget = await resolvePipelineTarget(options.runtime, {
    parent: {
      cwd: options.resolvedCwd,
      scope: parentScope,
      target: options.target,
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      repoPath: options.repoPath,
    },
    requested: options.step.target ?? { scope: 'inherit' },
  });
  const executionCheckoutRoot =
    options.step.target && options.step.target.scope !== 'inherit'
      ? getExecutionCheckoutRoot(resolvedTarget)
      : getExecutionCheckoutRoot(options);
  if (
    inputValues.cwd?.trim() &&
    resolvedTarget.scope !== 'global' &&
    resolvedTarget.target.scope !== 'global'
  ) {
    const legacyCwd = resolveChildCwd(resolvedTarget.cwd, inputValues.cwd);
    const legacyTarget: ResolvedPipelineExecutionTarget =
      resolvedTarget.target.scope === 'worktree'
        ? { ...resolvedTarget.target, path: legacyCwd }
        : { scope: 'directory', path: legacyCwd };
    resolvedTarget = {
      ...resolvedTarget,
      cwd: legacyCwd,
      target: legacyTarget,
      repoPath:
        resolvedTarget.target.scope === 'worktree'
          ? resolvedTarget.repoPath
          : legacyCwd,
    };
  }
  let resumesElsewhere = false;
  if (saved && options.runtime.admitChildPipeline) {
    const { place, elsewhere } = await savedChildPlace(
      saved.state,
      resolvedTarget,
      options.runtime,
    );
    resolvedTarget = place;
    resumesElsewhere = elsewhere;
  }
  if (parentResource) {
    const childFile =
      preferenceLocator?.type === 'file' && !packaged
        ? {
            cwd:
              options.pipelineSource?.cwd ??
              options.repoPath ??
              options.resolvedCwd,
            filePath: preferenceLocator.value,
          }
        : undefined;
    if (options.executionContext === undefined)
      await options.runtime.resolvePipelineResource?.(
        pipelineId,
        parentResource,
        childFile,
        resolvedTarget,
      );
    else
      await options.runtime.resolvePipelineResource?.(
        pipelineId,
        parentResource,
        childFile,
        resolvedTarget,
        options.executionContext,
      );
  }
  const normalizedChildPipeline = normalizePipeline(pipeline, {
    defaultShell: getDefaultShellTypeForCurrentProcess(),
  });
  if (
    !executionContextSatisfies(
      normalizedChildPipeline.scope,
      resolvedTarget.scope,
    )
  ) {
    throw new Error(
      `Step "${options.step.id}" in job "${options.jobId}" targets scope "${resolvedTarget.scope}" but child workflow "${pipelineId}" supports [${normalizedChildPipeline.scope.join(', ')}]`,
    );
  }
  const parentStepId = options.parentStepId ?? options.step.id;
  await fsp.appendFile(
    options.logFile,
    `[run-pipeline] starting ${pipelineId}\n`,
    'utf8',
  );

  const { executePipeline, resumePipeline } =
    await import('./pipeline-executor');
  const effectiveIteration = options.iteration ?? 1;
  const childAuthor =
    options.agentOrigin === undefined &&
    preferenceLocator?.type === 'stored' &&
    preferenceLocator.source === 'user'
      ? options.runtime.pipelineOwnership?.readAgentAuthor(preferenceLocator)
      : undefined;
  const childExecutionOptions = {
    cwd: resolvedTarget.cwd,
    executionCheckoutRoot,
    pipelineId,
    scope: resolvedTarget.scope,
    target: resolvedTarget.target,
    launchSecrets: options.launchSecrets,
    inputs: childInputs,
    ...(parentResource && !inputValues.pipeline?.trim()
      ? { inlinePipelineResource: parentResource }
      : {}),
    pipelineFileDir,
    ...(parentResource && preferenceLocator?.type === 'file'
      ? {
          pipelineSource: {
            cwd:
              options.pipelineSource?.cwd ??
              options.repoPath ??
              options.resolvedCwd,
            filePath: preferenceLocator.value,
          },
        }
      : {}),
    repoPath: resolvedTarget.repoPath,
    runtime: options.runtime,
    pipelinePackageOverlay: options.pipelinePackageOverlay,
    ...(options.pipelineAssets
      ? {
          assetPaths: options.pipelineAssets.asset_paths,
          ...(options.pipelineAssets.pipeline_data_dir === undefined
            ? {}
            : { pipelineDataDir: options.pipelineAssets.pipeline_data_dir }),
          ...(options.pipelineAssets.assets_dir === undefined
            ? {}
            : { assetsDir: options.pipelineAssets.assets_dir }),
        }
      : {}),
    depth: (options.depth ?? 0) + 1,
    eventName: resolveChildEventName(pipeline, options.canopy),
    eventData: options.canopy?.event,
    parentExecutionId: options.executionId,
    parentStepId: parentStepId,
    parentAttempt: options.attempt,
    parentIteration: effectiveIteration,
    projectId: resolvedTarget.projectId,
    worktreeId: resolvedTarget.worktreeId,
    initiationSource: options.initiationSource,
    initiator: options.initiator,
    agentOrigin: options.agentOrigin ?? childAuthor?.chat,
    botModeOrigins: unionStoredBotModeOrigins(
      options.botModeOrigins,
      authorBotModeOrigins(childAuthor),
    ),
    ...(options.childPipelineAuthorizations === undefined
      ? {}
      : { childPipelineAuthorizations: options.childPipelineAuthorizations }),
    ...(options.allowUnverifiedForegroundChildren
      ? { allowUnverifiedForegroundChildren: true }
      : {}),
    ...(options.executionContext === undefined
      ? {}
      : { executionContext: options.executionContext }),
    planId: options.planId,
    pipelinePreferenceLocator: preferenceLocator,
    modelConfig: options.modelConfig,
    agentTerminalMode: options.agentTerminalMode,
    claudeWorkerStrictMcp: options.claudeWorkerStrictMcp,
    onEvent: options.onEvent,
    onStepOutput: options.onStepOutput
      ? (event: StepOutputEvent): void => {
          const projectedEvent: StepOutputEvent = {
            executionId: options.executionId,
            jobId: options.jobId,
            jobName: options.jobName ?? options.jobId,
            stepId: buildNestedStepId(parentStepId, event.jobId, event.stepId),
            stepName: buildNestedStepId(
              parentStepId,
              event.jobId,
              event.stepName,
            ),
            attempt: options.attempt ?? 0,
            iteration: effectiveIteration,
            ...('recovery' in event ? { recovery: event.recovery } : {}),
            stream: event.stream,
            data: event.data,
          };
          options.onStepOutput?.(projectedEvent);
        }
      : undefined,
  };
  const childExecutionId =
    (saved && options.resumeChildExecutionId) ?? randomUUID();
  let childEnv = childEnvironment(options);
  const admitChild = async (stored?: ExecutionState): Promise<Pipeline> => {
    if (!options.runtime.admitChildPipeline) return pipeline;
    const repoPath =
      resolvedTarget.repoPath === undefined
        ? {}
        : { repoPath: resolvedTarget.repoPath };
    const step = {
      childExecutionId,
      depth: childExecutionOptions.depth,
      place: resolvedTarget,
      ...(resumesElsewhere && { resumesElsewhere: true as const }),
      ...(preferenceLocator && { preferenceLocator }),
      step: {
        executionId: options.executionId,
        jobId: options.jobId,
        stepId: parentStepId,
        attempt: options.attempt ?? 0,
        iteration: effectiveIteration,
      },
      signal: options.signal,
    };
    const admission = await options.runtime.admitChildPipeline(
      stored
        ? {
            ...step,
            kind: 'resume',
            pipelineId,
            pipeline: stored.pipeline_snapshot,
            inputs: stored.inputs,
            ...repoPath,
            ...(options.pipelinePackageOverlay && {
              packageOverlay: options.pipelinePackageOverlay,
            }),
          }
        : {
            ...step,
            kind: 'start',
            pipelineId,
            pipeline,
            inputs: childInputs,
            ...repoPath,
            ...(options.pipelinePackageOverlay && {
              packageOverlay: options.pipelinePackageOverlay,
            }),
          },
    );
    childEnv = childEnvironment(options, admission.env);
    return stored ? pipeline : (admission.pipeline ?? pipeline);
  };
  const assertChildStart = async (): Promise<void> => {
    await options.runtime.assertChildPipelineStart?.(
      pipelineId,
      preferenceLocator,
    );
  };
  const admittedPipeline = await admitChild(saved?.state);
  await options.onRunningStepPatch?.(parentStepId, {
    child_execution_id: childExecutionId,
    child_start_pending: undefined,
  });
  try {
    await assertChildStart();
  } catch (error) {
    if (!saved)
      await options.onRunningStepPatch?.(parentStepId, {
        child_execution_id: undefined,
      });
    throw error;
  }
  const assertNow = options.runtime.assertChildPipelineStartNow;
  const admitStart = assertNow
    ? (): void => assertNow(pipelineId, preferenceLocator)
    : undefined;
  const resumeChild = async (
    first: SavedChildResume,
  ): Promise<ExecutionHandle | StepResult> => {
    let decision = first;
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 1) {
        try {
          await admitChild(decision.state);
          await assertChildStart();
        } catch (error) {
          if (!options.signal.aborted) throw error;
        }
        if (options.signal.aborted)
          return stoppedBeforeChildResume(options, startedAt);
      }
      try {
        return await resumePipeline(childExecutionId, {
          ...childExecutionOptions,
          ...childEnv,
          claimRevision: decision.claim,
          ...(admitStart ? { admitStart } : {}),
          ...(decision.statusReasonIds.length
            ? { statusReasonIds: decision.statusReasonIds }
            : {}),
          ...(decision.pauseResponses.length
            ? { pauseResponses: decision.pauseResponses }
            : {}),
        });
      } catch (error) {
        const changed = await decideSavedChild(options);
        if (changed && changed.kind !== 'resume')
          return savedChildResult(changed, options, startedAt);
        if (!changed || !(error instanceof ExecutionRunChangedError))
          throw error;
        if (options.signal.aborted)
          return stoppedBeforeChildResume(options, startedAt);
        if (attempt >= MAX_CHILD_RESUMES)
          return savedChildResult(CHILD_KEPT_CHANGING, options, startedAt);
        decision = changed;
      }
    }
  };
  const childHandle = saved
    ? await resumeChild(saved)
    : await executePipeline(admittedPipeline, {
        ...childExecutionOptions,
        ...childEnv,
        ...(admitStart ? { admitStart } : {}),
        executionId: childExecutionId,
      });
  if ('outputs' in childHandle) return childHandle;

  const cancelChild = (): void => {
    void (isShutdownSignal(options.signal) && childHandle.pauseForShutdown
      ? childHandle.pauseForShutdown()
      : childHandle.cancel());
  };
  options.signal.addEventListener('abort', cancelChild, { once: true });
  if (options.signal.aborted) cancelChild();

  try {
    const childState = await childHandle.waitForCompletion();
    await fsp.appendFile(
      options.logFile,
      `[run-pipeline] completed ${pipelineId} with ${childState.status}\n`,
      'utf8',
    );

    return childStepResult(childState, options, startedAt);
  } finally {
    options.signal.removeEventListener('abort', cancelChild);
  }
}

function delegatedFolderTarget(
  options: RunStepOptions & { resolvedCwd: string },
  folder: string,
): { readonly scope: 'directory'; readonly path: string } {
  const root = getExecutionCheckoutRoot(options);
  const relative =
    typeof root === 'string' && !path.isAbsolute(folder)
      ? path.relative(root, path.resolve(options.resolvedCwd, folder))
      : null;
  if (
    relative === null ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  )
    throw new Error(
      `Step "${options.step.id}" targets a folder outside the run's checkout; a cloud run hands only a folder within it to its owner.`,
    );
  return {
    scope: 'directory',
    path: relative === '' ? '.' : relative.split(path.sep).join('/'),
  };
}

async function runDelegatedChildPipeline(
  options: RunStepOptions & { logFile: string; logMetadata: StepLogMetadata },
  child: {
    readonly delegate: NonNullable<ExecutionRuntime['delegateChildPipeline']>;
    readonly pipeline: Pipeline;
    readonly pipelineId: string;
    readonly inputs: Readonly<Record<string, string>>;
    readonly target: DelegatedChildPipelineRequest['target'];
    readonly startedAt: string;
  },
): Promise<StepResult> {
  const parentStepId = options.parentStepId ?? options.step.id;
  const attempt = options.attempt ?? 0;
  const iteration = options.iteration ?? 1;
  const childExecutionId = options.resumeChildExecutionId ?? randomUUID();
  await options.onRunningStepPatch?.(parentStepId, {
    child_execution_id: childExecutionId,
  });
  const idempotencyKey = buildPipelineHostIdempotencyKey({
    executionId: options.executionId,
    jobId: options.jobId,
    stepId: options.actionPath ?? parentStepId,
    attempt,
    iteration,
  });
  await fsp.appendFile(
    options.logFile,
    `[run-pipeline] delegating ${child.pipelineId} to its target\n`,
    'utf8',
  );
  let result: PipelineHostActionResult;
  try {
    result = await child.delegate({
      childExecutionId,
      pipelineId: child.pipelineId,
      document: JSON.stringify(child.pipeline),
      inputs: child.inputs,
      target: child.target,
      caller: {
        executionId: options.executionId,
        jobId: options.jobId,
        stepId: parentStepId,
        attempt,
        iteration,
        idempotencyKey,
        ...(options.pipelineId !== undefined && {
          pipelineId: options.pipelineId,
        }),
        ...(options.pipelineName !== undefined && {
          pipelineName: options.pipelineName,
        }),
        ...(options.executionContext !== undefined && {
          executionContext: options.executionContext,
        }),
        ...(options.initiationSource !== undefined && {
          initiationSource: options.initiationSource,
        }),
        ...(options.botModeOrigins !== undefined && {
          botModeOrigins: options.botModeOrigins,
        }),
        ...(options.agentOrigin !== undefined && {
          agentOrigin: options.agentOrigin,
        }),
        ...(options.initiator !== undefined && {
          initiator: options.initiator,
        }),
      },
      signal: options.signal,
      timeoutMs: (options.step.timeout_minutes ?? 360) * 60_000,
      artifactsDir: hostArtifactsDir(
        options.runtime.executionsDir,
        options.executionId,
        idempotencyKey,
      ),
    });
  } catch (error) {
    const cancelled = options.signal.aborted;
    return createStepResult({
      ...options.logMetadata,
      status: cancelled ? 'cancelled' : 'failure',
      conclusion: cancelled ? 'cancelled' : 'failure',
      outcome: cancelled ? 'cancelled' : 'failure',
      ...(!cancelled && {
        failure_origin: 'host_port',
        failure_code: reportExecutionEngineError(
          options.runtime,
          error,
          'child_pipeline',
        ),
      }),
      started_at: child.startedAt,
      completed_at: new Date().toISOString(),
      outputs: {},
      dynamic_env: {},
      log_file: options.logFile,
      child_execution_id: childExecutionId,
      error: cancelled
        ? 'Child workflow cancelled'
        : error instanceof Error
          ? error.message
          : 'Child workflow failed',
    });
  }
  const status = result.status === 'success' ? 'success' : 'failure';
  await fsp.appendFile(
    options.logFile,
    `[run-pipeline] completed ${child.pipelineId} with ${status}\n`,
    'utf8',
  );
  return createStepResult({
    ...options.logMetadata,
    status,
    conclusion: status,
    outcome: status,
    started_at: child.startedAt,
    completed_at: new Date().toISOString(),
    outputs: result.outputs,
    dynamic_env: {},
    log_file: options.logFile,
    child_execution_id: childExecutionId,
    ...(result.status === 'failure' ? { error: result.error } : {}),
  });
}

export interface InlineHostStorageSeams {
  spillAfterChars?: number;
  createRecordStore?: RecordStoreFactory;
}

async function runSpawnedProcess(
  processSpec: ProcessSpec,
  options: SpawnedProcessRunOptions &
    InlineHostStorageSeams & { runtime: ExecutionRuntime },
): Promise<CompletedProcessResult> {
  const spawnedProcessRunner = options.runtime.spawnedProcessRunner;
  if (spawnedProcessRunner) {
    try {
      return await spawnedProcessRunner(processSpec, options);
    } catch (error) {
      return {
        status: options.signal.aborted ? 'cancelled' : 'failure',
        conclusion: options.signal.aborted ? 'cancelled' : 'failure',
        outcome: options.signal.aborted ? 'cancelled' : 'failure',
        exit_code: options.signal.aborted ? undefined : 1,
        ...(!options.signal.aborted && {
          failure_origin: 'host_port',
          failure_code: reportExecutionEngineError(
            options.runtime,
            error,
            'process_host',
          ),
        }),
        error: error instanceof Error ? error.message : String(error),
        outputs: {},
        dynamic_env: {},
        log_file: options.logFile,
      };
    }
  }

  return runSpawnedProcessInline(processSpec, options);
}

export async function runSpawnedProcessInline(
  processSpec: ProcessSpec,
  options: SpawnedProcessRunOptions &
    InlineHostStorageSeams & { runtime?: ExecutionRuntime },
): Promise<CompletedProcessResult> {
  if (options.signal.aborted) {
    return {
      status: 'cancelled',
      conclusion: 'cancelled',
      outcome: 'cancelled',
      outputs: {},
      dynamic_env: {},
      log_file: options.logFile,
    };
  }

  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(options.logFile, { flags: 'a' });
    const logStreamFinished = finished(logStream);
    let settled = false;
    let timedOut = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let agentTerminalTimer: NodeJS.Timeout | undefined;
    let agentTerminalLineBuffer = '';
    const timers: { timeout?: NodeJS.Timeout } = {};
    let child: ReturnType<typeof spawn> | undefined;
    let resourceHandle: { unregister(): void } | null = null;
    const stdoutRedactor = new SecretValueRedactor(
      options.secretValues ?? [],
      options.spillAfterChars,
      options.createRecordStore,
    );
    let redactionFailure: Error | undefined;
    const pauseReasons = new Set<string>();
    let terminating = false;
    const beginTermination = (): void => {
      terminating = true;
      pauseReasons.clear();
      child?.stdout?.resume();
      child?.stderr?.resume();
    };
    const holdChild = (reason: string): void => {
      if (terminating) return;
      pauseReasons.add(reason);

      child?.stdout?.pause();
      child?.stderr?.pause();
    };
    const releaseChild = (reason: string): void => {
      pauseReasons.delete(reason);
      if (pauseReasons.size > 0) return;
      child?.stdout?.resume();
      child?.stderr?.resume();
    };
    const pairGuards: Record<'stdout' | 'stderr', SurrogatePairGuard> = {
      stdout: new SurrogatePairGuard(),
      stderr: new SurrogatePairGuard(),
    };
    let outputSealed = false;
    const storedInFlight: Record<'stdout' | 'stderr', number> = {
      stdout: 0,
      stderr: 0,
    };
    const endedAtRecord: Record<'stdout' | 'stderr', boolean> = {
      stdout: false,
      stderr: false,
    };
    const acceptsOutput = (
      stream: 'stdout' | 'stderr',
      redactor: SecretValueRedactor,
    ): boolean => {
      if (outputSealed || endedAtRecord[stream]) return false;
      if (
        terminating &&
        (storedInFlight[stream] > 0 ||
          redactor.completionInProgress ||
          redactor.hasStoredWork)
      ) {
        endedAtRecord[stream] = true;
        return false;
      }
      return true;
    };
    const writeOut = (stream: 'stdout' | 'stderr', text: string): void => {
      if (outputSealed || text.length === 0) return;

      const safe = pairGuards[stream].take(text);
      if (safe.length === 0) return;
      applyOutputBackpressure(logStream.write(safe));
      options.onOutput?.(stream, safe);
    };
    const flushPairGuards = (): void => {
      for (const stream of ['stdout', 'stderr'] as const) {
        const trailing = pairGuards[stream].flush();
        if (trailing.length === 0) continue;
        logStream.write(trailing);
        options.onOutput?.(stream, trailing);
      }
    };
    let logSinkHeld = false;
    const applyOutputBackpressure = (queueAccepted: boolean): void => {
      if (queueAccepted || !child || logSinkHeld) return;
      logSinkHeld = true;
      holdChild('log-sink');
      logStream.once('drain', () => {
        logSinkHeld = false;
        releaseChild('log-sink');
      });
    };
    let storedDrains: Promise<void> = Promise.resolve();
    let deadlineAt = Number.POSITIVE_INFINITY;
    const drainStorageWrites = (
      redactor: SecretValueRedactor,
      stream: 'stdout' | 'stderr',
    ): void => {
      const pending = redactor.takePendingDrain();
      if (!pending) return;
      const reason = `storage-${stream}`;
      holdChild(reason);
      const settle = pending
        .catch((error: unknown) => {
          redactionFailure ??=
            error instanceof Error ? error : new Error(String(error));
        })
        .finally(() => {
          releaseChild(reason);
        });
      storedDrains = storedDrains.then(() => settle);
    };
    const drainStored = (
      redactor: SecretValueRedactor,
      stream: 'stdout' | 'stderr',
    ): void => {
      drainStorageWrites(redactor, stream);
      const pending = redactor.takePendingCompletion();
      if (!pending) return;
      const reason = `stored-${stream}`;
      holdChild(reason);
      storedInFlight[stream] += 1;
      const settle = pending((text) => {
        writeOut(stream, text);
      })
        .catch((error: unknown) => {
          redactionFailure ??=
            error instanceof Error ? error : new Error(String(error));
        })
        .finally(() => {
          storedInFlight[stream] -= 1;
          releaseChild(reason);
        });
      storedDrains = storedDrains.then(() => settle);
    };
    const guardRedaction = (redact: () => string): string => {
      if (redactionFailure) return '';
      try {
        return redact();
      } catch (error) {
        redactionFailure =
          error instanceof Error ? error : new Error(String(error));
        if (child && child.exitCode === null && child.signalCode === null) {
          killChildProcessGroup(child, 'SIGTERM');
          scheduleForceKill(child);
        }
        return '';
      }
    };
    const stderrRedactor = new SecretValueRedactor(
      options.secretValues ?? [],
      options.spillAfterChars,
      options.createRecordStore,
    );
    const scheduleForceKill = (
      target: ReturnType<typeof spawn>,
      forceKillOptions?: { unref?: boolean },
    ): void => {
      if (forceKillTimer) {
        return;
      }
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined;
        killChildProcessGroup(target, 'SIGKILL');
      }, FORCE_KILL_DELAY_MS);
      if (forceKillOptions?.unref) {
        forceKillTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      if (!child) return;
      beginTermination();
      killChildProcessGroup(child, 'SIGTERM');
      scheduleForceKill(child);
    };

    const finalize = async (
      partial: Omit<
        CompletedProcessResult,
        'outputs' | 'dynamic_env' | 'log_file'
      >,
      finalizeOptions?: FinalizeProcessOptions,
    ): Promise<void> => {
      if (settled) {
        return;
      }
      settled = true;
      if (timers.timeout) {
        clearTimeout(timers.timeout);
      }
      if (forceKillTimer && !finalizeOptions?.preserveForceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
      if (agentTerminalTimer) {
        clearTimeout(agentTerminalTimer);
      }
      options.signal.removeEventListener('abort', onAbort);
      child?.stdout?.unpipe(logStream);
      child?.stderr?.unpipe(logStream);
      let abandon =
        partial.status === 'cancelled' || timedOut || options.signal.aborted;
      let abandonedAs: 'cancelled' | 'timeout' | undefined;
      let stopWatching: () => void = () => undefined;
      const abandonment = new Promise<'cancelled' | 'timeout'>((resolve) => {
        const onCancel = (): void => {
          resolve('cancelled');
        };
        options.signal.addEventListener('abort', onCancel, { once: true });
        const budget = setTimeout(
          () => {
            resolve('timeout');
          },
          Math.max(0, Math.min(deadlineAt - Date.now(), 2_147_483_647)),
        );
        stopWatching = (): void => {
          clearTimeout(budget);
          options.signal.removeEventListener('abort', onCancel);
        };
      });
      const untilAbandoned = async (
        work: Promise<unknown>,
      ): Promise<boolean> => {
        if (abandon) return false;
        const winner = await Promise.race([
          work.then(
            () => 'done' as const,
            () => 'done' as const,
          ),
          abandonment,
        ]);
        if (winner === 'done') return true;
        abandon = true;
        abandonedAs = winner;
        return false;
      };
      const streams = [
        [stdoutRedactor, 'stdout'],
        [stderrRedactor, 'stderr'],
      ] as const;
      const sweepStoredRecords = async (): Promise<void> => {
        for (const [redactor, stream] of streams) {
          if (abandon) return;
          const pending = redactor.takePendingCompletion();
          if (!pending) continue;
          storedInFlight[stream] += 1;
          const run = pending((text) => {
            writeOut(stream, text);
          })
            .catch((error: unknown) => {
              if (abandon) return;
              redactionFailure ??=
                error instanceof Error ? error : new Error(String(error));
            })
            .finally(() => {
              storedInFlight[stream] -= 1;
            });
          if (!(await untilAbandoned(run))) trackLateStorageCleanup(run);
        }
      };
      if (await untilAbandoned(storedDrains.catch(() => undefined)))
        await sweepStoredRecords();
      for (const [redactor, stream] of streams) {
        if (
          abandon &&
          (endedAtRecord[stream] ||
            storedInFlight[stream] > 0 ||
            redactor.hasStoredWork)
        )
          continue;
        writeOut(
          stream,
          guardRedaction(() => redactor.flush()),
        );
      }
      await sweepStoredRecords();
      if (!abandon) flushPairGuards();
      outputSealed = true;
      logStream.end();
      try {
        await logStreamFinished;
      } catch {}
      const disposal = Promise.all([
        storedDrains.catch(() => undefined),
        stdoutRedactor.disposeStorage(),
        stderrRedactor.disposeStorage(),
      ]);
      trackLateStorageCleanup(disposal);
      if (!abandon) await Promise.race([disposal, abandonment]);
      stopWatching();
      if (abandonedAs === 'timeout')
        partial = {
          ...partial,
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          error: stepTimedOutMessage(options.timeout_minutes * 60_000),
        };
      else if (abandonedAs === 'cancelled')
        partial = {
          ...partial,
          status: 'cancelled',
          conclusion: 'cancelled',
          outcome: 'cancelled',
        };
      resourceHandle?.unregister();

      let outputs: Record<string, string> = {};
      let dynamic_env: Record<string, string> = {};
      let outputReadFailure: Error | undefined;
      try {
        [outputs, dynamic_env] = await Promise.all([
          readOutputMap(options.outputFile),
          readOutputMap(options.envFile),
        ]);
      } catch (error) {
        outputs = {};
        dynamic_env = {};
        outputReadFailure =
          error instanceof Error ? error : new Error(String(error));
      }

      const requiredFailure = redactionFailure ?? outputReadFailure;
      if (requiredFailure) {
        resolve({
          ...partial,
          status: partial.status === 'cancelled' ? 'cancelled' : 'failure',
          exit_code: partial.exit_code ?? 1,
          error: requiredFailure.message,
          outputs,
          dynamic_env,
          log_file: options.logFile,
        });
        return;
      }

      resolve({
        ...partial,
        outputs,
        dynamic_env,
        log_file: options.logFile,
      });
    };

    const scheduleAgentTerminalWatchdog = (
      status: AgentTerminalResultStatus,
    ): void => {
      if (
        !child ||
        settled ||
        agentTerminalTimer ||
        options.agentTerminalResultGraceMs === undefined
      ) {
        return;
      }

      agentTerminalTimer = setTimeout(() => {
        void (async (): Promise<void> => {
          if (!child || settled) {
            return;
          }

          const outputs = await readOutputMap(options.outputFile).catch(
            (): Record<string, string> => ({}),
          );
          const hasActionOutputs = Object.keys(outputs).length > 0;

          killChildProcessGroup(child, 'SIGTERM');
          scheduleForceKill(child, { unref: true });

          if (status === 'success' && hasActionOutputs) {
            await finalize(
              {
                status: 'success',
                conclusion: 'success',
                outcome: 'success',
                exit_code: 0,
              },
              { preserveForceKillTimer: true },
            );
            return;
          }

          await finalize(
            {
              status: 'failure',
              conclusion: 'failure',
              outcome: 'failure',
              error:
                status === 'success'
                  ? `Agent emitted a terminal result but did not exit within ${options.agentTerminalResultGraceMs} ms before writing action outputs`
                  : `Agent emitted a terminal error result but did not exit within ${options.agentTerminalResultGraceMs} ms`,
            },
            { preserveForceKillTimer: true },
          );
        })();
      }, options.agentTerminalResultGraceMs);
      agentTerminalTimer.unref?.();
    };

    const observeAgentTerminalOutput = (chunk: Buffer | string): string => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (
        options.agentTerminalResultGraceMs === undefined ||
        agentTerminalTimer
      ) {
        return text;
      }

      agentTerminalLineBuffer += text;
      const lines = agentTerminalLineBuffer.split(/\r?\n/);
      agentTerminalLineBuffer = lines.pop() ?? '';
      if (agentTerminalLineBuffer.length > 16_384) {
        agentTerminalLineBuffer = agentTerminalLineBuffer.slice(-16_384);
      }

      for (const line of lines) {
        const status = parseAgentTerminalResultLine(line);
        if (status) {
          scheduleAgentTerminalWatchdog(status);
          break;
        }
      }

      return text;
    };

    try {
      const spawnSpec = wrapWindowsCommandShim(processSpec);
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: options.cwd,
        env: { ...options.env, ...processSpec.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: hostOperatingSystem() !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      void finalize({
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        exit_code: 1,
        error: String(error),
        failure_origin: 'spawn',
        failure_code: executionFailureCode(error),
      });
      return;
    }

    resourceHandle =
      typeof child.pid === 'number' && options.resource
        ? (options.runtime?.resourceMonitor?.registerProcess({
            id: `pipeline-step:${options.resource.executionId}:${options.resource.jobId}:${options.resource.stepId}:${String(options.resource.attempt)}:${String(child.pid)}`,
            groupId: 'pipelines',
            kind: 'pipeline-step',
            label: options.resource.label,
            pid: child.pid,
            processGroupId: child.pid,
            startedAt: new Date().toISOString(),
            metadata: {
              type: 'pipeline',
              pipeline: {
                executionId: options.resource.executionId,
                pipelineId: options.resource.pipelineId,
                pipelineName: options.resource.pipelineName,
                jobId: options.resource.jobId,
                stepId: options.resource.stepId,
                attempt: options.resource.attempt,
                iteration: options.resource.iteration,
              },
            },
          }) ?? null)
        : null;

    deadlineAt = Date.now() + options.timeout_minutes * 60_000;
    timers.timeout = setTimeout(() => {
      if (!child) {
        return;
      }
      timedOut = true;
      beginTermination();
      killChildProcessGroup(child, 'SIGTERM');
      scheduleForceKill(child);
    }, options.timeout_minutes * 60_000);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      observeAgentTerminalOutput(chunk);
      if (!acceptsOutput('stdout', stdoutRedactor)) return;
      const text = guardRedaction(() => stdoutRedactor.redactChunk(chunk));
      writeOut('stdout', text);
      drainStored(stdoutRedactor, 'stdout');
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (!acceptsOutput('stderr', stderrRedactor)) return;
      const text = guardRedaction(() => stderrRedactor.redactChunk(chunk));
      writeOut('stderr', text);
      drainStored(stderrRedactor, 'stderr');
    });

    options.signal.addEventListener('abort', onAbort, { once: true });
    if (options.signal.aborted) {
      onAbort();
    }

    child.on('error', async (error) => {
      await finalize({
        status: options.signal.aborted ? 'cancelled' : 'failure',
        conclusion: options.signal.aborted ? 'cancelled' : 'failure',
        outcome: options.signal.aborted ? 'cancelled' : 'failure',
        error: String(error),
        ...(!options.signal.aborted && {
          failure_origin: 'spawn',
          failure_code: executionFailureCode(error),
        }),
      });
    });

    child.on('close', async (code) => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }

      if (options.signal.aborted) {
        await finalize({
          status: 'cancelled',
          conclusion: 'cancelled',
          outcome: 'cancelled',
        });
        return;
      }

      if (timedOut) {
        await finalize({
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          error: stepTimedOutMessage(options.timeout_minutes * 60_000),
          exit_code: code ?? undefined,
        });
        return;
      }

      if (code === 0) {
        await finalize({
          status: 'success',
          conclusion: 'success',
          outcome: 'success',
          exit_code: 0,
        });
        return;
      }

      await finalize({
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        exit_code: code ?? undefined,
        error: `Process exited with code ${code ?? 'unknown'}`,
      });
    });
  });
}

async function postProcessSpawnedResult(
  result: CompletedProcessResult,
  options: RunStepOptions,
): Promise<CompletedProcessResult> {
  const notificationResult = extractNotificationOutputs(result.outputs);
  if (notificationResult && 'error' in notificationResult) {
    return {
      ...result,
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      exit_code: result.exit_code ?? 1,
      error: notificationResult.error,
      outputs: sanitizeNotificationOutputKeys(result.outputs),
    };
  }

  await Promise.resolve()
    .then(() =>
      options.onStepPostProcess?.({
        step: options.step,
        outputs: result.outputs,
        notifications: notificationResult?.notifications,
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        executionId: options.executionId,
        jobId: options.jobId,
        attempt: options.attempt ?? 0,
        iteration: options.iteration ?? 0,
        depth: options.depth ?? 0,
      }),
    )
    .catch(async (error: unknown) => {
      const code = reportExecutionEngineError(
        options.runtime,
        error,
        'post_step_hook',
      );
      await fsp
        .appendFile(
          result.log_file,
          `[post-step] Couldn't deliver this step's notices (${code}).\n`,
          'utf8',
        )
        .catch(() => undefined);
    });

  return {
    ...result,
    outputs: sanitizeNotificationOutputKeys(result.outputs),
  };
}

export function isAgentFailureMetadata(
  value: unknown,
  allowUnclassified = false,
): value is AgentActionFailureMetadata {
  if (!isRecord(value)) return false;
  const metadata = value;
  const classification = isRecord(metadata.classification)
    ? metadata.classification
    : null;
  return (
    metadata.version === 1 &&
    (metadata.provider === 'claude' ||
      metadata.provider === 'codex' ||
      metadata.provider === 'ollama' ||
      metadata.provider === 'cursor' ||
      metadata.provider === 'copilot' ||
      metadata.provider === 'opencode' ||
      metadata.provider === 'antigravity') &&
    (metadata.agent_harness === undefined ||
      metadata.agent_harness === 'claude' ||
      metadata.agent_harness === 'codex' ||
      metadata.agent_harness === 'cursor' ||
      metadata.agent_harness === 'copilot' ||
      metadata.agent_harness === 'opencode' ||
      metadata.agent_harness === 'antigravity') &&
    typeof metadata.had_agent_activity === 'boolean' &&
    typeof metadata.message === 'string' &&
    (metadata.session_id === undefined ||
      typeof metadata.session_id === 'string') &&
    (metadata.transcript_file === undefined ||
      typeof metadata.transcript_file === 'string') &&
    (allowUnclassified ||
      (Boolean(classification) &&
        typeof classification?.kind === 'string' &&
        RECOVERABLE_REASON_KINDS.has(classification.kind) &&
        typeof classification.code === 'string' &&
        RECOVERABLE_REASON_CODES.has(classification.code) &&
        classification.provider === metadata.provider &&
        (classification.account_scope === 'native' ||
          classification.account_scope === 'ai_credits' ||
          classification.account_scope === 'local') &&
        typeof classification.diagnostic_message === 'string' &&
        (classification.model === undefined ||
          typeof classification.model === 'string') &&
        (classification.resets_at === undefined ||
          typeof classification.resets_at === 'string')))
  );
}

function failurePathIsAllowed(
  filePath: string,
  tempDir: string,
  executionDir: string,
): boolean {
  return (
    path.isAbsolute(filePath) &&
    (isPathInside(tempDir, filePath) || isPathInside(executionDir, filePath))
  );
}

export async function buildAgentRecoveryStepResult(options: {
  result: CompletedProcessResult;
  step: NormalizedStep;
  tempDir: string;
  executionDir: string;
  attempt: number;
  iteration: number;
  jobId: string;
  stepId: string;
  model?: string;
  childId?: string;
  shutdown?: boolean;
  crashed?: boolean;
  priorAgentActivity?: boolean;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
}): Promise<Partial<StepResult> | null> {
  if (
    (options.result.status !== 'failure' &&
      !(options.shutdown && options.result.status === 'cancelled')) ||
    (options.step.uses !== 'builtin/agent-prompt' &&
      options.step.uses !== 'builtin/agent-resume')
  ) {
    return null;
  }
  const metadataFile = options.crashed
    ? undefined
    : options.result.outputs.agent_failure_metadata_file;
  if (
    (!metadataFile && !options.shutdown) ||
    (metadataFile &&
      !failurePathIsAllowed(
        metadataFile,
        options.tempDir,
        options.executionDir,
      ))
  )
    return null;
  try {
    const parsed: unknown =
      options.shutdown && !metadataFile
        ? await readShutdownAgentMetadata(
            options.result.log_file,
            options.step,
            options.model,
          )
        : metadataFile
          ? JSON.parse(await fsp.readFile(metadataFile, 'utf8'))
          : null;
    if (!isAgentFailureMetadata(parsed, options.shutdown)) return null;
    const metadata = parsed;
    if (options.crashed) metadata.had_agent_activity = true;
    if (options.priorAgentActivity) metadata.had_agent_activity = true;
    const transcriptFile =
      metadata.transcript_file ??
      options.result.outputs.agent_failure_transcript_file;
    if (
      transcriptFile &&
      !failurePathIsAllowed(
        transcriptFile,
        options.tempDir,
        options.executionDir,
      )
    ) {
      return null;
    }
    if (
      !options.shutdown &&
      metadata.had_agent_activity &&
      !metadata.session_id
    ) {
      return {
        outputs: sanitizeAgentFailureOutputKeys(options.result.outputs),
        error:
          'Agent recovery invariant failed: provider activity was captured without a resumable session ID',
      };
    }
    const detectedAt = new Date().toISOString();
    const reasonId = randomUUID();
    let durableTranscriptFile = transcriptFile;
    if (transcriptFile && !isPathInside(options.executionDir, transcriptFile)) {
      const recoveryDir = path.join(options.executionDir, 'recovery');
      await fsp.mkdir(recoveryDir, { recursive: true });
      durableTranscriptFile = path.join(
        recoveryDir,
        `${sanitizePathSegment(options.jobId)}--${sanitizePathSegment(
          options.stepId,
        )}--${reasonId}.jsonl`,
      );
      await fsp.copyFile(transcriptFile, durableTranscriptFile);
    }
    const classification = options.shutdown
      ? {
          kind: 'app_shutdown' as const,
          code: 'app_shutdown' as const,
          provider: metadata.provider,
          account_scope: metadata.classification?.account_scope,
          model: options.model,
          resets_at: undefined,
          diagnostic_message:
            'Application stopped. Resume this step after restart.',
        }
      : metadata.classification;
    if (!classification) return null;
    if (
      options.accountProxyRouted &&
      !options.shutdown &&
      classification.kind !== 'provider_temporarily_unavailable' &&
      !(
        classification.kind === 'provider_usage_limit' &&
        options.accountProxyConnectionId
      )
    ) {
      return null;
    }
    const harness =
      metadata.agent_harness ??
      (metadata.provider === 'codex' ? 'codex' : 'claude');
    const diagnosticMessage = redactSecrets(
      classification.diagnostic_message.trim(),
    ).slice(0, 2000);
    const reason: PipelineStatusReason = {
      id: reasonId,
      kind: classification.kind,
      code: classification.code,
      provider: classification.provider,
      agent_harness: harness,
      account_scope: classification.account_scope,
      ...(options.accountProxyConnectionId
        ? { account_proxy_connection_id: options.accountProxyConnectionId }
        : {}),
      ...((classification.model ?? options.model)
        ? { model: classification.model ?? options.model }
        : {}),
      detected_at: detectedAt,
      ...(classification.resets_at
        ? { resets_at: classification.resets_at }
        : {}),
      ...(diagnosticMessage ? { diagnostic_message: diagnosticMessage } : {}),
      source: {
        job_id: options.jobId,
        step_id: options.stepId,
        attempt: options.attempt,
        iteration: options.iteration,
      },
    };
    return {
      status: 'paused',
      conclusion: undefined,
      outcome: undefined,
      outputs: sanitizeAgentFailureOutputKeys(options.result.outputs),
      dynamic_env: {},
      error:
        options.shutdown && metadata.had_agent_activity && !metadata.session_id
          ? 'The interrupted agent has no saved session ID. Automatic resume is unavailable.'
          : redactSecrets(metadata.message).slice(0, 2000),
      pause_reason: reason,
      ...(metadata.had_agent_activity && !metadata.session_id
        ? {}
        : {
            agent_recovery: {
              version: 2,
              reason_id: reasonId,
              ...(options.accountProxyConnectionId
                ? {
                    account_proxy_connection_id:
                      options.accountProxyConnectionId,
                  }
                : {}),
              action:
                options.step.uses === 'builtin/agent-resume'
                  ? 'agent-resume'
                  : 'agent-prompt',
              provider: metadata.provider,
              harness,
              step_id: options.stepId,
              ...(metadata.session_id
                ? { session_id: metadata.session_id }
                : {}),
              had_agent_activity: metadata.had_agent_activity,
              strategy: metadata.had_agent_activity
                ? 'continue_session'
                : 'restart_step',
              recovery_count: 0,
              paused_at: detectedAt,
              ...(durableTranscriptFile
                ? { transcript_file: durableTranscriptFile }
                : {}),
              failure_message: redactSecrets(metadata.message).slice(0, 2000),
            },
          }),
      recovery_count: 0,
    };
  } catch {
    return null;
  }
}

function recoveryCheckpointForStep(
  options: Pick<RunStepOptions, 'recoveryCheckpoint' | 'parentStepId' | 'step'>,
): AgentRecoveryCheckpoint | undefined {
  const checkpoint = options.recoveryCheckpoint;
  if (!checkpoint) return undefined;
  const stepId = options.parentStepId ?? options.step.id;
  if (checkpoint.step_id) {
    return checkpoint.step_id === stepId ? checkpoint : undefined;
  }
  return options.parentStepId ? undefined : checkpoint;
}

function normalizeCompositeSteps(
  parentStep: NormalizedStep,
  steps: Pipeline['jobs'][string]['steps'],
): NormalizedStep[] {
  const normalized = normalizePipeline(
    {
      name: 'Composite Action',
      on: 'dispatch',
      defaults: {
        run: {
          shell: parentStep.shell,
          working_directory: parentStep.working_directory,
        },
      },
      jobs: {
        composite: {
          timeout_minutes: parentStep.timeout_minutes,
          steps,
        },
      },
    },
    {
      defaultShell: getDefaultShellTypeForCurrentProcess(),
    },
  );

  return normalized.jobs.composite.steps;
}

function createStepResult(
  partial: Partial<StepResult> & Pick<StepResult, 'status'>,
): StepResult {
  return {
    status: partial.status,
    conclusion: partial.conclusion,
    outcome: partial.outcome,
    outputs: partial.outputs ?? {},
    dynamic_env: partial.dynamic_env ?? {},
    started_at: partial.started_at,
    completed_at: partial.completed_at,
    exit_code: partial.exit_code,
    error: partial.error,
    failure_origin: partial.failure_origin,
    failure_code: partial.failure_code,
    ...(partial.bot_mode_block === undefined
      ? {}
      : { bot_mode_block: partial.bot_mode_block }),
    log_file: partial.log_file,
    resolved_run: partial.resolved_run,
    log_format_hint: partial.log_format_hint,
    agent_provider: partial.agent_provider,
    agent_harness: partial.agent_harness,
    agent_account_type: partial.agent_account_type,
    agent_model: partial.agent_model,
    agent_runtime_model: partial.agent_runtime_model,
    agent_model_config: partial.agent_model_config,
    model_alias: partial.model_alias,
    model_alias_name: partial.model_alias_name,
    model_alias_plugin_collection_ids:
      partial.model_alias_plugin_collection_ids,
    agentTerminalMode: partial.agentTerminalMode,
    workerId: partial.workerId,
    workerQueued: partial.workerQueued,
    agent_recovery: partial.agent_recovery,
    agent_recovery_history: partial.agent_recovery_history,
    recovery_count: partial.recovery_count,
    pause_reason: partial.pause_reason,
    pause_reasons: partial.pause_reasons,
    child_execution_id: partial.child_execution_id,
    selected_child_reason_ids: partial.selected_child_reason_ids,
    child_pause: partial.child_pause,
    child_pause_reason_id: partial.child_pause_reason_id,
    credits_refusal: partial.credits_refusal,
    failed_child_execution_id: partial.failed_child_execution_id,
  };
}

export function childInputPause(
  childState: ExecutionState,
): Pick<StepResult, 'child_pause' | 'child_pause_reason_id'> {
  if (childState.status !== 'paused') return {};
  const pause = childState.pending_pauses.find(
    (checkpoint) => checkpoint.kind === 'input' && checkpoint.request,
  );
  if (pause === undefined) return {};
  const reason = childState.status_reasons.find(
    (candidate) =>
      candidate.kind === 'input_required' &&
      candidate.source.job_id === pause.job_id &&
      candidate.source.step_id === pause.step_id,
  );
  return {
    child_pause: structuredClone(pause),
    ...(reason ? { child_pause_reason_id: reason.id } : {}),
  };
}

function resolveExplicitAgentModel(
  value: PipelineScalar | undefined,
): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  return resolveModelAlias(trimmed);
}

function resolveStepPluginCollectionIds(step: NormalizedStep): string[] {
  if (
    step.uses !== 'builtin/agent-prompt' &&
    step.uses !== 'builtin/agent-resume'
  ) {
    return [];
  }
  const raw = step.with?.plugin_collection_id;
  if (typeof raw !== 'string') {
    return [];
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? [trimmed] : [];
}

function appendAgentSystemPrompt(
  existing: string | undefined,
  instructions: string,
): string | undefined {
  const trimmed = instructions.trim();
  if (!trimmed) {
    return existing;
  }
  const block = `You are now a user defined agent with these additional instructions: ${trimmed}`;
  return existing?.trim() ? `${existing}\n\n${block}` : block;
}

interface ResolvedPipelineModelInputs {
  inputValues: Record<string, string>;
  selectedModel?: string;
  runtimeModel?: string;
  aliasId?: string;
  aliasName?: string;
  agentId?: string;
  agentModelOverride?: boolean;
  aliasPluginCollectionIds: string[];
  syntheticSelectionsByCollectionId?: Record<string, ChatTabPluginSelections>;
}

function pipelineRuntimeModel(
  model: string,
  runtime: ExecutionRuntime,
): string {
  const admitted = runtime.nativeModelPlan?.find(
    (route) => route.selection === model || route.requestModel === model,
  );
  return admitted?.requestModel ?? resolveModelAlias(model);
}

function isRuntimeBaseModelAvailable(model: string): boolean {
  return isSelectableAgentOverrideModel(model);
}

function preferenceToDefaults(
  preference: PipelineModelAliasPreference | undefined,
): PipelineModelAliasDefaults | undefined {
  if (!preference || preference.mode === 'reset') {
    return undefined;
  }
  if (preference.mode === 'agent') {
    return {
      agent_id: preference.agent_id,
      ...(preference.base !== undefined ? { base: preference.base } : {}),
    };
  }
  return {
    base: preference.base,
    ...(preference.instructions !== undefined
      ? { instructions: preference.instructions }
      : {}),
    ...(preference.plugin_collection_id
      ? { plugin_collection_id: preference.plugin_collection_id }
      : {}),
  };
}

function assertPipelineRuntimeModelIsNotAgentModel(model: string): void {
  const resolvedModel = resolveModelAlias(model);
  if (resolvedModel.startsWith(AGENT_MODEL_PREFIX)) {
    throw new Error(
      `Agent model IDs are not supported directly in workflow steps. Define a model_aliases entry with defaults.agent_id: ${resolvedModel} and use the alias id in with.model.`,
    );
  }
}

async function resolveAgentAliasInputs(options: {
  aliasId: string;
  aliasName: string;
  agentId: string;
  inputValues: Record<string, string>;
  runtime: ExecutionRuntime;
  scope?: PipelineModelPolicyScope;
}): Promise<ResolvedPipelineModelInputs> {
  const { aliasId, aliasName, agentId, inputValues, runtime } = options;
  if (!runtime.resolvePipelineAgentModelAlias) {
    throw new Error(
      `Workflow model alias "${aliasId}" references Agent "${agentId}", but Agent resolution is unavailable in this runtime.`,
    );
  }
  const resolution = await runtime.resolvePipelineAgentModelAlias(
    agentId,
    options.scope,
  );
  if (!resolution) {
    throw new Error(
      `Workflow model alias "${aliasId}" references Agent "${agentId}", but that Agent is not available locally.`,
    );
  }
  if (!isRuntimeBaseModelAvailable(resolution.base)) {
    throw new Error(
      `Workflow model alias "${aliasId}" references Agent "${agentId}", but Agent "${resolution.name}" uses unavailable base model "${resolution.base}". Edit the Agent or choose another model.`,
    );
  }
  const systemPrompt = appendAgentSystemPrompt(
    inputValues.system_prompt,
    resolution.instructions ?? '',
  );
  const syntheticId = `${AGENT_MODEL_SYNTHETIC_PLUGIN_COLLECTION_PREFIX}${resolution.agentId}`;
  const runtimeModel = pipelineRuntimeModel(resolution.base, runtime);
  return {
    inputValues: {
      ...inputValues,
      model: runtimeModel,
      ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
    },
    selectedModel: aliasId,
    runtimeModel,
    aliasId,
    aliasName,
    agentId: resolution.agentId,
    agentModelOverride: parseAgentRouteModelId(agentId) !== null,
    aliasPluginCollectionIds: resolution.pluginSelections ? [syntheticId] : [],
    syntheticSelectionsByCollectionId: resolution.pluginSelections
      ? { [syntheticId]: resolution.pluginSelections }
      : undefined,
  };
}

export async function resolvePipelineModelInputs(options: {
  step: NormalizedStep;
  inputValues: Record<string, string>;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  runtime: ExecutionRuntime;
  scope?: PipelineModelPolicyScope;
}): Promise<ResolvedPipelineModelInputs> {
  const { step, inputValues } = options;
  if (!step.uses || !MODEL_AWARE_AGENT_ACTIONS.has(step.uses)) {
    return { inputValues, aliasPluginCollectionIds: [] };
  }
  const selectedModel = inputValues.model?.trim();
  if (!selectedModel) {
    return { inputValues, aliasPluginCollectionIds: [] };
  }

  const alias = options.modelAliases?.find(
    (candidate) => candidate.id === selectedModel,
  );
  if (alias) {
    const preferenceDefaults = preferenceToDefaults(
      options.modelAliasPreferences?.[alias.id],
    );
    const defaults = preferenceDefaults ?? alias.defaults;
    if (!defaults) {
      throw new Error(
        `Workflow model alias "${alias.id}" requires a model configuration, but no run preference or workflow default was provided. Configure the alias in the dispatch modal or schedule settings.`,
      );
    }
    if ('agent_id' in defaults) {
      return resolveAgentAliasInputs({
        aliasId: alias.id,
        aliasName: alias.name,
        agentId: resolvePipelineAgentAliasRoute(defaults),
        inputValues,
        runtime: options.runtime,
        ...(options.scope ? { scope: options.scope } : {}),
      });
    }
    assertPipelineRuntimeModelIsNotAgentModel(defaults.base);
    const systemPrompt = appendAgentSystemPrompt(
      inputValues.system_prompt,
      defaults.instructions ?? '',
    );
    const runtimeModel = pipelineRuntimeModel(defaults.base, options.runtime);
    return {
      inputValues: {
        ...inputValues,
        model: runtimeModel,
        ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
      },
      selectedModel: alias.id,
      runtimeModel,
      aliasId: alias.id,
      aliasName: alias.name,
      aliasPluginCollectionIds: defaults.plugin_collection_id
        ? [defaults.plugin_collection_id]
        : [],
    };
  }

  const pipelineModel = resolvePipelineModelAlias(selectedModel);
  const resolvedModel = pipelineRuntimeModel(
    options.runtime.resolveOwnerGatewayModel
      ? await options.runtime.resolveOwnerGatewayModel(
          pipelineModel,
          options.scope,
        )
      : pipelineModel,
    options.runtime,
  );
  assertPipelineRuntimeModelIsNotAgentModel(resolvedModel);
  return {
    inputValues:
      resolvedModel === selectedModel
        ? inputValues
        : { ...inputValues, model: resolvedModel },
    selectedModel,
    runtimeModel: resolvedModel,
    aliasPluginCollectionIds: [],
  };
}

export function pipelinePluginSelectionsAddPlugins(
  selections: ChatTabPluginSelections | undefined,
): boolean {
  return (
    selections !== undefined &&
    (selections.collectionIds.length > 0 ||
      (selections.bundleIds?.length ?? 0) > 0 ||
      selections.skillRefs.length > 0 ||
      selections.pluginRefs.length > 0 ||
      (selections.mcpServerRefs?.length ?? 0) > 0)
  );
}

export interface PipelineModelAliasTarget {
  readonly base: string;
  readonly plugins: boolean;
  readonly agent: boolean;
  readonly pluginSource?:
    | { readonly kind: 'agent'; readonly selections: ChatTabPluginSelections }
    | { readonly kind: 'collection'; readonly collectionId: string };
}

export async function resolvePipelineModelAliasTarget(
  alias: PipelineModelAlias,
  preference: PipelineModelAliasPreference | undefined,
  resolveAgent: (
    agentId: string,
  ) => Promise<PipelineAgentModelAliasResolution | null>,
): Promise<PipelineModelAliasTarget | null> {
  const defaults = preferenceToDefaults(preference) ?? alias.defaults;
  if (!defaults) return null;
  if ('agent_id' in defaults) {
    const resolution = await resolveAgent(
      resolvePipelineAgentAliasRoute(defaults),
    );
    if (!resolution || !isRuntimeBaseModelAvailable(resolution.base))
      return null;
    const plugins = pipelinePluginSelectionsAddPlugins(
      resolution.pluginSelections,
    );
    return {
      base: resolution.base,
      plugins,
      agent: true,
      ...(resolution.pluginSelections && {
        pluginSource: {
          kind: 'agent' as const,
          selections: resolution.pluginSelections,
        },
      }),
    };
  }
  if (resolveModelAlias(defaults.base).startsWith(AGENT_MODEL_PREFIX))
    return null;
  return {
    base: defaults.base,
    plugins: Boolean(defaults.plugin_collection_id),
    agent: false,
    ...(defaults.plugin_collection_id && {
      pluginSource: {
        kind: 'collection' as const,
        collectionId: defaults.plugin_collection_id.trim(),
      },
    }),
  };
}

export function resolveHostStepModel(options: {
  value: string;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
}): string {
  const alias = options.modelAliases?.find(
    (candidate) => candidate.id === options.value,
  );
  if (alias) {
    const defaults =
      preferenceToDefaults(options.modelAliasPreferences?.[alias.id]) ??
      alias.defaults;
    if (!defaults) {
      throw new Error(
        `Workflow model alias "${alias.id}" requires a model configuration, but no run preference or workflow default was provided. Configure the alias in the dispatch modal or schedule settings.`,
      );
    }
    if ('agent_id' in defaults) {
      return resolvePipelineAgentAliasRoute(defaults);
    }
    if (defaults.instructions?.trim() || defaults.plugin_collection_id) {
      throw new Error(
        `Model alias "${alias.id}" sets instructions or plugins, which a chat message can't carry.`,
      );
    }
    assertPipelineRuntimeModelIsNotAgentModel(defaults.base);
    return defaults.base;
  }
  const resolvedModel = resolveModelAlias(
    resolvePipelineModelAlias(options.value),
  );
  assertPipelineRuntimeModelIsNotAgentModel(resolvedModel);
  return resolvedModel;
}

interface ModelInputKeySpec {
  input: string;
  preferenceEnvSuffix?: string;
  runnerDefault?: string;
  pinForAction?: string;
}

const MODEL_INPUT_KEY_SPECS: readonly ModelInputKeySpec[] = [
  { input: 'model' },
  {
    input: 'commit_model',
    preferenceEnvSuffix: 'PREF_COMMIT_GENERATION_MODEL',
    runnerDefault: 'haiku',
    pinForAction: 'builtin/git-commit-push',
  },
  {
    input: 'pr_model',
    preferenceEnvSuffix: 'PREF_PR_GENERATION_MODEL',
    runnerDefault: 'sonnet',
    pinForAction: 'builtin/github-create-pr',
  },
];

type ModelPolicyProbeSource = 'step' | 'action-default' | 'provider-default';

interface ModelPolicyProbe {
  input: string;
  probeModel: string;
  displayModel: string;
  source: ModelPolicyProbeSource;
  pin: boolean;
}

async function resolvePipelineAliasProbeModel(options: {
  value: string;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  runtime: ExecutionRuntime;
  scope?: PipelineModelPolicyScope;
}): Promise<string> {
  const alias = options.modelAliases?.find(
    (candidate) => candidate.id === options.value,
  );
  if (!alias) {
    return options.value;
  }
  const defaults =
    preferenceToDefaults(options.modelAliasPreferences?.[alias.id]) ??
    alias.defaults;
  if (!defaults) {
    return options.value;
  }
  if ('agent_id' in defaults) {
    const resolution = await options.runtime.resolvePipelineAgentModelAlias?.(
      resolvePipelineAgentAliasRoute(defaults),
      options.scope,
    );
    return resolution?.base ?? options.value;
  }
  return defaults.base;
}

function aliasProbeScope(
  uses: string | undefined,
  rawInputValues: Record<string, string>,
  scope: PipelineModelPolicyScope,
): PipelineModelPolicyScope {
  if (uses !== 'builtin/send-agent-message') return scope;
  const projectId = rawInputValues.project_id?.trim();
  const destination =
    projectId ||
    (rawInputValues.bot_id?.trim() ? APP_ADVISOR_PROJECT_ID : undefined);
  if (!destination) return scope;
  return {
    projectId: destination,
    ...(scope.executionContext
      ? { executionContext: scope.executionContext }
      : {}),
  };
}

async function collectModelPolicyProbes(options: {
  action: ResolvedActionRuntime;
  uses: string | undefined;
  rawInputValues: Record<string, string>;
  resolved: ResolvedPipelineModelInputs;
  env: Record<string, string>;
  modelAliases?: readonly PipelineModelAlias[];
  modelAliasPreferences?: Record<string, PipelineModelAliasPreference>;
  runtime: ExecutionRuntime;
  scope: PipelineModelPolicyScope;
}): Promise<ModelPolicyProbe[]> {
  const declaredInputs = options.action.definition.inputs ?? {};
  const probes: ModelPolicyProbe[] = [];
  const aliasScope = aliasProbeScope(
    options.uses,
    options.rawInputValues,
    options.scope,
  );
  let orgPolicyActive: Promise<boolean> | undefined;
  const isOrgPolicyActive = (): Promise<boolean> => {
    orgPolicyActive ??= options.runtime.isOrgModelPolicyActive(options.scope);
    return orgPolicyActive;
  };

  for (const spec of MODEL_INPUT_KEY_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(declaredInputs, spec.input)) {
      continue;
    }

    const pinnable =
      spec.pinForAction !== undefined && options.uses === spec.pinForAction;

    if (spec.input === 'model' && options.resolved.runtimeModel) {
      probes.push({
        input: spec.input,
        probeModel: options.resolved.runtimeModel,
        displayModel:
          options.resolved.selectedModel ?? options.resolved.runtimeModel,
        source: 'step',
        pin: false,
      });
      continue;
    }

    const rawValue = options.rawInputValues[spec.input];
    const namedValue = rawValue?.trim();
    if (namedValue) {
      probes.push({
        input: spec.input,
        probeModel: await resolvePipelineAliasProbeModel({
          value: namedValue,
          modelAliases: options.modelAliases,
          modelAliasPreferences: options.modelAliasPreferences,
          runtime: options.runtime,
          scope: aliasScope,
        }),
        displayModel: namedValue,
        source: 'step',
        pin: pinnable ? await isOrgPolicyActive() : false,
      });
      continue;
    }

    const preferenceValue =
      rawValue === undefined && spec.preferenceEnvSuffix
        ? getBrandEnv(options.env, spec.preferenceEnvSuffix)?.trim()
        : undefined;
    const derivedValue = preferenceValue || spec.runnerDefault;
    if (derivedValue) {
      probes.push({
        input: spec.input,
        probeModel: await resolvePipelineAliasProbeModel({
          value: derivedValue,
          modelAliases: options.modelAliases,
          modelAliasPreferences: options.modelAliasPreferences,
          runtime: options.runtime,
          scope: aliasScope,
        }),
        displayModel: derivedValue,
        source: 'action-default',
        pin: pinnable ? await isOrgPolicyActive() : false,
      });
      continue;
    }

    if (options.action.definition.runs.using === 'host') {
      continue;
    }

    probes.push({
      input: spec.input,
      probeModel: DEFAULT_CLAUDE_MODEL,
      displayModel: DEFAULT_CLAUDE_MODEL,
      source: 'provider-default',
      pin: await isOrgPolicyActive(),
    });
  }

  return probes;
}

export function mergePipelinePluginSelections(
  base: ChatTabPluginSelections | undefined,
  extra: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  if (!base) return extra;
  if (!extra) return base;
  const seenCollections = new Set<string>();
  const collectionIds: string[] = [];
  for (const id of [...base.collectionIds, ...extra.collectionIds]) {
    if (!id || seenCollections.has(id)) continue;
    seenCollections.add(id);
    collectionIds.push(id);
  }
  const skillRefs = [...base.skillRefs];
  for (const ref of extra.skillRefs) {
    if (
      !skillRefs.some(
        (entry) =>
          entry.sourceId === ref.sourceId && entry.skillName === ref.skillName,
      )
    ) {
      skillRefs.push(ref);
    }
  }
  const pluginRefs = [...base.pluginRefs];
  for (const ref of extra.pluginRefs) {
    if (
      !pluginRefs.some(
        (entry) =>
          entry.marketplaceId === ref.marketplaceId &&
          entry.pluginName === ref.pluginName,
      )
    ) {
      pluginRefs.push(ref);
    }
  }
  const mcpServerRefs = [...(base.mcpServerRefs ?? [])];
  for (const ref of extra.mcpServerRefs ?? []) {
    if (
      !mcpServerRefs.some(
        (entry) =>
          entry.serverId === ref.serverId && entry.configId === ref.configId,
      )
    ) {
      mcpServerRefs.push(ref);
    }
  }
  const mcpHttpAuthPreferences = new Map(
    (base.mcpHttpAuthPreferences ?? []).map((entry) => [
      mcpHttpAuthTargetKey(entry.target),
      entry,
    ]),
  );
  for (const entry of extra.mcpHttpAuthPreferences ?? []) {
    mcpHttpAuthPreferences.set(mcpHttpAuthTargetKey(entry.target), entry);
  }
  return {
    collectionIds,
    skillRefs,
    pluginRefs,
    ...(mcpServerRefs.length > 0 ? { mcpServerRefs } : {}),
    ...(mcpHttpAuthPreferences.size > 0
      ? { mcpHttpAuthPreferences: Array.from(mcpHttpAuthPreferences.values()) }
      : {}),
  };
}

function stepClaudeConfigDir(options: RunStepOptions): string | undefined {
  return (
    options.env?.CLAUDE_CONFIG_DIR ??
    options.secretEnv?.CLAUDE_CONFIG_DIR ??
    stepBaseEnv(options).CLAUDE_CONFIG_DIR
  );
}

function stepBaseEnv(
  options: RunStepOptions,
): Readonly<Record<string, string | undefined>> {
  return options.runtime.processEnvironment ?? process.env;
}

function sameClaudeConfigDir(
  childEnv: Record<string, string | undefined>,
  inspected: string | undefined,
  cwd: string,
): boolean {
  const home = claudeChildHome(childEnv, hostOperatingSystem() === 'win32');
  return isSameClaudePath(
    effectiveClaudeConfigDir(childEnv.CLAUDE_CONFIG_DIR, cwd, home),
    effectiveClaudeConfigDir(inspected, cwd, home),
  );
}

function stepHome(options: RunStepOptions): string | undefined {
  return claudeChildHome(
    {
      ...stepBaseEnv(options),
      ...options.secretEnv,
      ...options.env,
    },
    hostOperatingSystem() === 'win32',
  );
}

function withoutUnusedMcpServerRefs(
  selections: ChatTabPluginSelections,
  options: Pick<RunStepOptions, 'runtime' | 'claudeWorkerStrictMcp'>,
): ChatTabPluginSelections {
  if (
    options.runtime.agentPromptWorker ||
    options.claudeWorkerStrictMcp === true ||
    !selections.mcpServerRefs?.length
  )
    return selections;
  return { ...selections, mcpServerRefs: [] };
}

async function materializePluginCollectionRuntime(
  options: RunStepOptions & {
    effectiveCwd: string;
    settingSources: readonly SettingSource[];
    logFile: string;
    agentProvider?: AgentProviderType;
    pluginCollectionIds?: string[];
    syntheticSelectionsByCollectionId?: Record<string, ChatTabPluginSelections>;
    hostClaudeConfig?: {
      configDir?: string;
      home?: string;
      sessionId?: string;
    };
    terminalWorker?: boolean;
  },
): Promise<{
  env: Record<string, string>;
  mcpServers: Record<string, unknown>;
  unfilledMcpServers?: boolean;
  hasLocalClaudePlugins: boolean;
  selections?: ChatTabPluginSelections;
  claudeModAdmission?: ClaudeModAdmissionLaunch;
  claudeModAdmissionConfigDir?: string;
  checksClaudeMods?: boolean;
}> {
  const collectionIds = options.pluginCollectionIds ?? [
    ...resolveStepPluginCollectionIds(options.step),
  ];
  const shouldResolveClaudeRuntime =
    options.agentProvider !== 'codex' &&
    options.agentProvider !== 'cursor' &&
    options.agentProvider !== 'copilot' &&
    options.agentProvider !== 'opencode' &&
    options.agentProvider !== 'antigravity';
  const claudeModAdmissionContext: ClaudeModAdmissionContext | undefined =
    shouldResolveClaudeRuntime
      ? await options.runtime.resolveClaudeModAdmissionContext?.({
          cwd: options.effectiveCwd,
          settingSources: options.settingSources,
          claudeConfigDir: options.hostClaudeConfig
            ? effectiveClaudeConfigDir(
                options.hostClaudeConfig.configDir,
                options.effectiveCwd,
                options.hostClaudeConfig.home,
              )
            : effectiveClaudeConfigDir(
                stepClaudeConfigDir(options),
                options.effectiveCwd,
                stepHome(options),
              ),
          ...(options.hostClaudeConfig?.home !== undefined
            ? { home: options.hostClaudeConfig.home }
            : {}),
          ...(options.hostClaudeConfig?.sessionId !== undefined
            ? { sessionId: options.hostClaudeConfig.sessionId }
            : {}),
        })
      : undefined;
  if (
    collectionIds.length === 0 &&
    !options.syntheticSelectionsByCollectionId &&
    !options.pipelinePackageOverlay &&
    !claudeModAdmissionContext
  ) {
    return { env: {}, mcpServers: {}, hasLocalClaudePlugins: false };
  }

  let selections: ChatTabPluginSelections | undefined;
  for (const collectionId of collectionIds) {
    const snapshot = options.resolvedPluginCollections?.[collectionId];
    const synthetic = options.syntheticSelectionsByCollectionId?.[collectionId];
    if (!snapshot && !synthetic) {
      throw new Error(
        `Plugin collection "${collectionId}" was not resolved for this execution.`,
      );
    }
    if (snapshot) {
      for (const warning of snapshot.missingOptionalDefaults ?? []) {
        await fsp.appendFile(
          options.logFile,
          `[plugin-collection] ${warning.warning}\n`,
          'utf8',
        );
      }
      selections = mergePipelinePluginSelections(
        selections,
        snapshot.selections,
      );
    }
    if (synthetic) {
      selections = mergePipelinePluginSelections(selections, synthetic);
    }
  }

  const rootDir = getPipelineExecutionPluginRuntimeDir(
    options.runtime.executionsDir,
    options.executionId,
    options.jobId,
    options.parentStepId ?? options.step.id,
    options.childId,
  );
  const runtimeDirs = {
    rootDir,
    claudePluginDir: path.join(rootDir, 'claude-sdk-plugin'),
  };
  const claudeRuntime = shouldResolveClaudeRuntime
    ? resolvePlugins(
        withoutUnusedMcpServerRefs(
          selections ?? {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
          options,
        ),
        options.projectId ?? 'pipeline',
        options.worktreeId ?? options.executionId,
        options.parentStepId ?? options.step.id,
        {
          purpose: 'claude-session',
          runtimeDirs,
          packageOverlay: options.pipelinePackageOverlay,
          claudeModAdmissionContext,
          claudeModAdmissionCwd: options.effectiveCwd,
          claudeModAdmissionSettingSources: options.settingSources,
          standaloneMcpValues: 'defer',
        },
      )
    : undefined;
  for (const warning of claudeRuntime?.warnings ?? []) {
    await fsp.appendFile(
      options.logFile,
      `[plugin-collection] ${warning}\n`,
      'utf8',
    );
  }
  const standalone = claudeRuntime
    ? await fillStandaloneMcpValues(
        claudeRuntime,
        options.terminalWorker && claudeRuntime.sdkPlugins.length === 0
          ? options.runtime.readStandaloneMcpValues
          : undefined,
        { signal: options.signal },
      )
    : undefined;
  for (const { serverId, message } of standalone?.valuesUnavailable ?? []) {
    await fsp.appendFile(
      options.logFile,
      `[plugin-collection] MCP server "${serverId}" skipped: ${message}\n`,
      'utf8',
    );
  }

  const env = {
    ...(claudeRuntime
      ? {
          [brandEnvName('CLAUDE_SDK_PLUGINS')]: JSON.stringify(
            claudeRuntime.sdkPlugins.map((plugin) => plugin.path),
          ),
        }
      : {}),
  };
  return {
    env,
    mcpServers: standalone?.mcpServers ?? {},
    unfilledMcpServers: (standalone?.valuesUnavailable.length ?? 0) > 0,
    hasLocalClaudePlugins: (claudeRuntime?.sdkPlugins.length ?? 0) > 0,
    ...(claudeRuntime?.claudeModAdmission
      ? {
          claudeModAdmission: claudeRuntime.claudeModAdmission,
          checksClaudeMods: claudeModAdmissionContext?.enabled === true,
          ...(claudeModAdmissionContext?.claudeConfigDir
            ? {
                claudeModAdmissionConfigDir:
                  claudeModAdmissionContext.claudeConfigDir,
              }
            : {}),
        }
      : {}),
    ...(selections ? { selections } : {}),
  };
}

function reportToolAllowName(): string {
  return `mcp__${BRAND.tools.namespace}__ReportStructuredResult`;
}

function mapWorkerPermission(
  preset: PermissionPreset,
  structured: boolean,
): AgentPromptWorkerPermission {
  const reportTool = structured ? [reportToolAllowName()] : [];
  switch (preset) {
    case 'read_only':
      return {
        tools: [...READ_ONLY_TOOLS],
        allowedTools: [...READ_ONLY_TOOLS, ...reportTool],
      };
    case 'dangerous_all':
      return {
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
      };
    case 'plan':
      return { permissionMode: 'plan' };
    case 'none':
    default:
      return {
        tools: [],
        allowedTools: reportTool,
      };
  }
}

async function writeWorkerAgentOutputs(options: {
  tempDir: string;
  logFile: string;
  sessionId: string;
  transcript: string;
  rawText: string;
  textResponse: string;
  structured?: unknown;
  proposedPlan?: string;
}): Promise<Record<string, string>> {
  const outputDir = path.join(options.tempDir, 'worker-agent-output');
  await fsp.mkdir(outputDir, { recursive: true });
  await fsp.writeFile(options.logFile, options.transcript, 'utf8');
  const textFile = path.join(outputDir, 'text-response.txt');
  await fsp.writeFile(textFile, options.rawText, 'utf8');
  const outputs: Record<string, string> = {
    session_id: options.sessionId,
    transcript_file: options.logFile,
    text_response: options.textResponse,
    text_response_file: textFile,
  };
  if (options.structured !== undefined) {
    const json = JSON.stringify(options.structured);
    const jsonFile = path.join(outputDir, 'json-response.json');
    await fsp.writeFile(
      jsonFile,
      `${JSON.stringify(options.structured, null, 2)}\n`,
      'utf8',
    );
    outputs.json_response = json;
    outputs.json_response_file = jsonFile;
  }
  if (options.proposedPlan) {
    const planFile = path.join(outputDir, 'proposed-plan.md');
    await fsp.writeFile(planFile, `${options.proposedPlan}\n`, 'utf8');
    outputs.proposed_plan_file = planFile;
  }
  return outputs;
}

function resolveCodexStepFastMode(
  rawFastMode: string | undefined,
  runModelConfig: AgentModelConfig | undefined,
): boolean {
  if (
    (rawFastMode === undefined || rawFastMode.trim().length === 0) &&
    readCodexSpeedRecord(runModelConfig) === 'ultrafast'
  ) {
    throw new Error(
      'Workflows do not support Ultra fast. Set fast_mode on this step, or run the workflow with Regular or Fast.',
    );
  }
  return parseBooleanInput(rawFastMode, 'fast_mode', false);
}

async function maybeRunCodexPrompt(options: {
  runStepOptions: RunStepOptions;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  ledgerAttempt?: PipelineLedgerAttempt | null;
}): Promise<StepResult | null> {
  const { runStepOptions, inputValues, ledgerAttempt } = options;
  const isResume = runStepOptions.step.uses === 'builtin/agent-resume';
  if (runStepOptions.step.uses !== 'builtin/agent-prompt' && !isResume) {
    return null;
  }
  const resolvedModel = resolveExplicitAgentModel(inputValues.model);
  if (!resolvedModel) {
    return null;
  }
  const harness =
    recoveryCheckpointForStep(runStepOptions)?.harness ??
    getExecutionHarnessForModel(resolvedModel);
  if (harness !== 'codex') return null;
  const runner = runStepOptions.runtime.codexPromptRunner;
  if (!runner) {
    throw new Error(
      'Codex pipeline actions require a host Codex runtime; no runner was configured.',
    );
  }
  const fastMode = resolveCodexStepFastMode(
    inputValues.fast_mode,
    runStepOptions.modelConfig,
  );
  const rawSessionId = isResume ? inputValues.session_id?.trim() : undefined;
  const resumeSessionId = rawSessionId || undefined;
  if (isResume && !resumeSessionId) {
    throw new Error('session_id is required for builtin/agent-resume');
  }
  const schema = parseStructuredSchema(inputValues.structured_output_schema);
  const parsedPermissionPreset = parsePermissionPreset(
    inputValues.permission_preset,
  );
  const authoredPermissionPreset =
    runStepOptions.step.with?.permission_preset === undefined ||
    runStepOptions.step.with?.permission_preset === null
      ? undefined
      : String(runStepOptions.step.with.permission_preset).trim();
  if (
    parsedPermissionPreset === 'none' &&
    authoredPermissionPreset === 'none'
  ) {
    throw new Error(CODEX_NONE_PRESET_REFUSAL);
  }
  const permissionPreset =
    parsedPermissionPreset === 'none' ? 'read_only' : parsedPermissionPreset;
  validateStructuredOutputInputs(permissionPreset, schema);
  const prompt = applyPlanPromptRequirement(
    await resolvePrompt({
      prompt: inputValues.prompt,
      promptFile: inputValues.prompt_file,
    }),
    permissionPreset,
  );
  return runCodexTurn({
    ...options,
    runner,
    resolvedModel,
    prompt,
    schema,
    permissionPreset,
    fastMode,
    resumeSessionId,
    systemPrompt: inputValues.system_prompt,
    thinkingLevel: parseThinkingEffort(inputValues.thinking_effort),
    ledgerAttempt,
  });
}

async function runCodexTurn(options: {
  runStepOptions: RunStepOptions;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  runner: CodexPromptRunner;
  resolvedModel: NonNullable<CodexPromptRunnerRequest['model']>;
  prompt: string;
  schema: CodexPromptRunnerRequest['schema'];
  permissionPreset: CodexPromptRunnerRequest['permissionPreset'];
  fastMode: boolean;
  resumeSessionId: string | undefined;
  systemPrompt: string | undefined;
  thinkingLevel: CodexPromptRunnerRequest['thinkingLevel'];
  ledgerAttempt?: PipelineLedgerAttempt | null;
  appendTranscript?: boolean;
  timeoutMs?: number;
  onRunnerResult?: (
    result: CodexPromptRunnerResult,
    invocation: {
      accountProxyRouted: boolean;
      accountProxyConnectionId: string | undefined;
      secretValues: readonly string[];
    },
  ) => void;
}): Promise<StepResult> {
  const {
    runStepOptions,
    pluginCollectionRuntime,
    effectiveCwd,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    runner,
    resolvedModel,
    prompt,
    schema,
    permissionPreset,
    fastMode,
    resumeSessionId,
    ledgerAttempt,
  } = options;
  const harness = 'codex';
  const transcriptLog = await openHostRunnerTranscriptLog({
    runStepOptions,
    logFile,
    stepId,
    attempt,
    iteration,
    append: options.appendTranscript === true,
  });
  const routingContext = buildStepAiCreditsRoutingContext(runStepOptions);
  let streamedTranscriptLength = 0;
  let transcriptFailure: Error | undefined;
  let result: CodexPromptRunnerResult;
  let harnessInvocation: ModelHarnessInvocation | undefined;
  let transcriptSecretValues: readonly string[] = [];
  try {
    const hostSecretValues = await hostAgentSecretValues(runStepOptions);
    harnessInvocation = runStepOptions.runtime.resolveModelHarnessInvocation
      ? await runStepOptions.runtime.resolveModelHarnessInvocation(
          resolvedModel,
          {
            harness,
            ...routingContext,
          },
        )
      : undefined;
    transcriptSecretValues = [
      ...hostSecretValues,
      ...getSecretValues(harnessInvocation?.envOverride ?? {}),
    ];
    result = await runner.runCodexPrompt({
      cwd: effectiveCwd,
      prompt,
      environment: sanitizeCodexSpawnEnvironment({
        ...runStepOptions.env,
        ...runStepOptions.secretEnv,
      }),
      systemPrompt: options.systemPrompt,
      schema,
      resumeSessionId,
      model: resolvedModel,
      ...(harnessInvocation ? { harnessInvocation } : {}),
      thinkingLevel: options.thinkingLevel,
      fastMode,
      totalTimeoutMs:
        options.timeoutMs ?? runStepOptions.step.timeout_minutes * 60_000,
      permissionPreset,
      pluginSelections: pluginCollectionRuntime.selections,
      packageOverlay: runStepOptions.pipelinePackageOverlay,
      projectId: runStepOptions.projectId,
      worktreeId: runStepOptions.worktreeId,
      allowNoNativeAuthFallback: routingContext.allowNoNativeAuthFallback,
      ...(ledgerAttempt ? { ledgerAttemptKey: ledgerAttempt.attemptKey } : {}),
      ...(routingContext.executionContext !== undefined
        ? { executionContext: routingContext.executionContext }
        : {}),
      executionId: runStepOptions.executionId,
      jobId: runStepOptions.jobId,
      stepId,
      attempt,
      childId: runStepOptions.childId,
      stepLabel: runStepOptions.step.name ?? stepId,
      signal: runStepOptions.signal,
      linkTarget: {
        page: 'pipelines',
        kind: 'pipeline-execution',
        projectId: runStepOptions.projectId,
        worktreeId: runStepOptions.worktreeId,
        pipelineExecutionId: runStepOptions.executionId,
      },
      onTranscriptLine: (line) => {
        streamedTranscriptLength += line.length + 1;
        try {
          const redacted = `${redactSerializedJsonLine(line, transcriptSecretValues)}\n`;
          const logPosition = transcriptLog.append(redacted);
          try {
            transcriptLog.emit(redacted, logPosition);
          } catch {}
        } catch (error) {
          transcriptFailure ??=
            error instanceof Error ? error : new Error(String(error));
        }
      },
    });
  } finally {
    if (routingContext.routeSessionId) {
      await runStepOptions.runtime.releaseAiCreditsRouting?.(
        routingContext.routeSessionId,
      );
    }
  }

  options.onRunnerResult?.(result, {
    accountProxyRouted: harnessInvocation?.accountProxyRouted === true,
    accountProxyConnectionId: harnessInvocation?.accountProxyConnectionId,
    secretValues: transcriptSecretValues,
  });
  return finishHostRunnerStep({
    runStepOptions,
    result,
    accountProxyRouted: harnessInvocation?.accountProxyRouted === true,
    accountProxyConnectionId: harnessInvocation?.accountProxyConnectionId,
    accountProxySessionId: routingContext.routeSessionId,
    resolvedModel,
    streamedTranscriptLength,
    transcriptFailure: () => transcriptFailure,
    transcriptLog,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    secretValues: transcriptSecretValues,
  });
}

interface HostRunnerTranscriptLog {
  append(chunk: string): StepOutputLogPosition | undefined;
  emit(data: string, logPosition?: StepOutputLogPosition): void;
  awaitLog(): Promise<void>;
}

async function openHostRunnerTranscriptLog(options: {
  runStepOptions: RunStepOptions;
  logFile: string;
  stepId: string;
  attempt: number;
  iteration: number;
  append?: boolean;
}): Promise<HostRunnerTranscriptLog> {
  const { runStepOptions, logFile, stepId, attempt, iteration } = options;
  const recovery = runStepOptions.recovery ?? 0;
  let logWriteError: Error | undefined;
  const recordLogWriteError = (error: unknown): void => {
    logWriteError ??= error instanceof Error ? error : new Error(String(error));
    invalidateStepLogGeneration(logFile);
  };
  let positions: StepLogPositionCursor | undefined;
  try {
    positions = options.append
      ? await openAppendingStepLogCursor(logFile)
      : await resetStepLogForPositionedWriter(logFile);
  } catch (error) {
    recordLogWriteError(error);
  }
  let logWrite: Promise<void> = Promise.resolve();
  return {
    append(chunk: string): StepOutputLogPosition | undefined {
      const logPosition = positions?.claim(chunk);
      logWrite = logWrite
        .then(() => fsp.appendFile(logFile, chunk, 'utf8'))
        .catch(recordLogWriteError);
      return logPosition;
    },
    emit(data: string, logPosition?: StepOutputLogPosition): void {
      runStepOptions.onStepOutput?.({
        executionId: runStepOptions.executionId,
        jobId: runStepOptions.jobId,
        jobName: runStepOptions.jobName ?? runStepOptions.jobId,
        stepId,
        stepName: runStepOptions.step.name ?? stepId,
        attempt,
        iteration,
        ...(recovery > 0 ? { recovery } : {}),
        stream: 'stdout',
        data,
        ...(logPosition ? { logPosition } : {}),
      });
    },
    async awaitLog(): Promise<void> {
      await logWrite;
      if (logWriteError) {
        throw logWriteError;
      }
    },
  };
}

async function finishHostRunnerStep(options: {
  runStepOptions: RunStepOptions;
  result: CodexPromptRunnerResult;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  accountProxySessionId?: string;
  resolvedModel: string;
  streamedTranscriptLength: number;
  transcriptFailure?: () => Error | undefined;
  transcriptLog: HostRunnerTranscriptLog;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  secretValues: readonly string[];
}): Promise<StepResult> {
  const {
    runStepOptions,
    result,
    resolvedModel,
    streamedTranscriptLength,
    transcriptLog,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    secretValues,
  } = options;

  const transcriptRemainder = result.transcript.slice(streamedTranscriptLength);
  const remainderLines = transcriptRemainder.split('\n');
  const redactedRemainder = remainderLines
    .map((line, index) =>
      index === remainderLines.length - 1 && line.length === 0
        ? line
        : redactSerializedJsonLine(line, secretValues),
    )
    .join('\n');
  if (redactedRemainder.length > 0) {
    const logPosition = transcriptLog.append(redactedRemainder);
    transcriptLog.emit(redactedRemainder, logPosition);
  }
  await transcriptLog.awaitLog();
  const recordedTranscriptFailure = options.transcriptFailure?.();
  if (recordedTranscriptFailure && result.status === 'success') {
    return createStepResult({
      ...logMetadata,
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      exit_code: 1,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      error: recordedTranscriptFailure.message,
      outputs: {},
      dynamic_env: {},
      log_file: logFile,
    });
  }
  if (result.status !== 'success') {
    const redactedFailureMessage = redactWorkerSecretValues(
      result.failure.message,
      secretValues,
    );
    if (
      result.status === 'cancelled' &&
      !isShutdownSignal(runStepOptions.signal)
    ) {
      return createStepResult({
        ...logMetadata,
        status: 'cancelled',
        conclusion: 'cancelled',
        outcome: 'cancelled',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        error: redactedFailureMessage,
        outputs: {
          ...(result.aiCreditsRouted
            ? { [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true' }
            : {}),
          ...(result.modelGatewayRouted
            ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
            : {}),
          ...(options.accountProxyRouted
            ? accountProxyRouteOutputs(options.accountProxySessionId)
            : {}),
        },
        dynamic_env: {},
        log_file: logFile,
      });
    }
    const metadataFile = path.join(tempDir, 'agent-failure.json');
    const redactedClassification = result.failure.classification
      ? {
          ...result.failure.classification,
          diagnostic_message: redactWorkerSecretValues(
            result.failure.classification.diagnostic_message,
            secretValues,
          ),
        }
      : undefined;
    await fsp.writeFile(
      metadataFile,
      `${JSON.stringify(
        {
          ...result.failure,
          message: redactedFailureMessage,
          ...(redactedClassification
            ? { classification: redactedClassification }
            : {}),
          transcript_file: logFile,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    const failedResult: CompletedProcessResult = {
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      exit_code: 1,
      error: redactedFailureMessage,
      outputs: {
        agent_failure_metadata_file: metadataFile,
        agent_failure_transcript_file: logFile,
      },
      dynamic_env: {},
      log_file: logFile,
    };
    const agentRecoveryResult = await buildAgentRecoveryStepResult({
      result: failedResult,
      shutdown: isShutdownSignal(runStepOptions.signal),
      step: runStepOptions.step,
      tempDir,
      executionDir: path.join(
        runStepOptions.runtime.executionsDir,
        runStepOptions.executionId,
      ),
      attempt,
      iteration,
      jobId: runStepOptions.jobId,
      stepId,
      model: resolvedModel,
      childId: runStepOptions.childId,
      priorAgentActivity:
        recoveryCheckpointForStep(runStepOptions)?.had_agent_activity === true,
      accountProxyRouted: options.accountProxyRouted === true,
      accountProxyConnectionId: options.accountProxyConnectionId,
    });
    return createStepResult({
      ...logMetadata,
      ...failedResult,
      ...(agentRecoveryResult ?? {}),
      outputs: {
        ...(agentRecoveryResult?.outputs ?? failedResult.outputs),
        ...(result.aiCreditsRouted
          ? { [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true' }
          : {}),
        ...(result.modelGatewayRouted
          ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
          : {}),
        ...(options.accountProxyRouted
          ? accountProxyRouteOutputs(options.accountProxySessionId)
          : {}),
      },
      started_at: startedAt,
      completed_at: new Date().toISOString(),
    });
  }
  const redactedTranscript = await fsp.readFile(logFile, 'utf8');
  const redactedWorkerRawText = redactWorkerSecretValues(
    result.rawText,
    secretValues,
  );
  const outputs = await writeWorkerAgentOutputs({
    tempDir,
    logFile,
    sessionId: result.sessionId,
    transcript: redactedTranscript,
    rawText: redactedWorkerRawText,
    textResponse: redactNormalizedText(result.rawText, secretValues),
    structured: redactWorkerStructuredValue(result.structured, secretValues),
    proposedPlan:
      result.proposedPlan === undefined
        ? undefined
        : redactWorkerSecretValues(result.proposedPlan, secretValues),
  });
  return createStepResult({
    ...logMetadata,
    status: 'success',
    conclusion: 'success',
    outcome: 'success',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    outputs: {
      ...outputs,
      ...(result.aiCreditsRouted
        ? { [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true' }
        : {}),
      ...(result.modelGatewayRouted
        ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
        : {}),
      ...(options.accountProxyRouted
        ? accountProxyRouteOutputs(options.accountProxySessionId)
        : {}),
    },
    dynamic_env: {},
    log_file: logFile,
  });
}

const CURSOR_RECOVERY_MODEL_MISSING =
  'This step paused while running on Cursor, and its model no longer resolves. Set its model to a Cursor model, then resume.';

async function maybeRunAccountProviderPrompt(options: {
  runStepOptions: RunStepOptions;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  ledgerAttempt?: PipelineLedgerAttempt | null;
}): Promise<StepResult | null> {
  const { runStepOptions, inputValues } = options;
  const isResume = runStepOptions.step.uses === 'builtin/agent-resume';
  if (runStepOptions.step.uses !== 'builtin/agent-prompt' && !isResume) {
    return null;
  }
  const resolvedModel = resolveExplicitAgentModel(inputValues.model);
  const checkpointHarness = recoveryCheckpointForStep(runStepOptions)?.harness;
  if (!resolvedModel) {
    if (isNativeOnlyHarness(checkpointHarness))
      throw new Error(
        checkpointHarness === 'cursor'
          ? CURSOR_RECOVERY_MODEL_MISSING
          : checkpointHarness === 'antigravity'
            ? 'This step paused on Google. Select its Google subscription model before resuming.'
            : checkpointHarness === 'opencode'
              ? 'This step paused on OpenCode. Select its OpenCode model before resuming.'
              : 'This step paused on Copilot. Select its Copilot model before resuming.',
      );
    return null;
  }
  const harness =
    checkpointHarness ?? getExecutionHarnessForModel(resolvedModel);
  if (
    harness !== 'cursor' &&
    harness !== 'copilot' &&
    harness !== 'opencode' &&
    harness !== 'antigravity'
  )
    return null;
  const rawSessionId = isResume ? inputValues.session_id?.trim() : undefined;
  const resumeSessionId = rawSessionId || undefined;
  if (isResume && !resumeSessionId) {
    throw new Error('session_id is required for builtin/agent-resume');
  }
  const schema = parseStructuredSchema(inputValues.structured_output_schema);
  const permissionPreset = parsePermissionPreset(inputValues.permission_preset);
  validateStructuredOutputInputs(permissionPreset, schema);
  const prompt = applyPlanPromptRequirement(
    await resolvePrompt({
      prompt: inputValues.prompt,
      promptFile: inputValues.prompt_file,
    }),
    permissionPreset,
  );
  return runAccountProviderTurn({
    ...options,
    harness,
    resolvedModel,
    prompt,
    schema,
    resumeSessionId,
    permissionPreset,
    ...(harness === 'antigravity' ||
    harness === 'opencode' ||
    harness === 'copilot'
      ? { thinkingLevel: parseThinkingEffort(inputValues.thinking_effort) }
      : {}),
  });
}

const HOST_HELPER_APPLY_MIN_MS = 30_000;

type AccountProviderHarness = 'cursor' | 'copilot' | 'opencode' | 'antigravity';

function isAccountProviderHarness(
  harness: string | undefined,
): harness is AccountProviderHarness {
  return (
    harness === 'cursor' ||
    harness === 'copilot' ||
    harness === 'opencode' ||
    harness === 'antigravity'
  );
}

async function runAccountProviderTurn(options: {
  runStepOptions: RunStepOptions;
  harness: AccountProviderHarness;
  resolvedModel: string;
  prompt: string;
  schema: ReturnType<typeof parseStructuredSchema>;
  resumeSessionId?: string;
  permissionPreset: ReturnType<typeof parsePermissionPreset>;
  thinkingLevel?: ReturnType<typeof parseThinkingEffort>;
  appendTranscript?: boolean;
  timeoutMs?: number;
  onRunnerResult?: (result: CodexPromptRunnerResult) => void;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  ledgerAttempt?: PipelineLedgerAttempt | null;
}): Promise<StepResult> {
  const {
    runStepOptions,
    harness,
    resolvedModel,
    prompt,
    schema,
    resumeSessionId,
    permissionPreset,
    inputValues,
    pluginCollectionRuntime,
    effectiveCwd,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    ledgerAttempt,
  } = options;
  const runPrompt =
    harness === 'antigravity'
      ? runStepOptions.runtime.antigravityPromptRunner?.runAntigravityPrompt.bind(
          runStepOptions.runtime.antigravityPromptRunner,
        )
      : harness === 'opencode'
        ? runStepOptions.runtime.opencodePromptRunner?.runOpenCodePrompt.bind(
            runStepOptions.runtime.opencodePromptRunner,
          )
        : harness === 'copilot'
          ? runStepOptions.runtime.copilotPromptRunner?.runCopilotPrompt.bind(
              runStepOptions.runtime.copilotPromptRunner,
            )
          : runStepOptions.runtime.cursorPromptRunner?.runCursorPrompt.bind(
              runStepOptions.runtime.cursorPromptRunner,
            );
  if (!runPrompt) {
    throw new Error(
      `${harness === 'antigravity' ? 'Google' : harness === 'opencode' ? 'OpenCode' : harness === 'copilot' ? 'Copilot' : 'Cursor'} pipeline actions require a host ${harness === 'antigravity' ? 'Google' : harness === 'opencode' ? 'OpenCode' : harness === 'copilot' ? 'Copilot' : 'Cursor'} runtime; no runner was configured.`,
    );
  }
  const transcriptSecretValues = await hostAgentSecretValues(runStepOptions);
  let streamedTranscriptLength = 0;
  let transcriptFailure: Error | undefined;
  const transcriptLog = await openHostRunnerTranscriptLog({
    runStepOptions,
    logFile,
    stepId,
    attempt,
    iteration,
    append: options.appendTranscript === true,
  });
  const executionCheckoutRoot = getExecutionCheckoutRoot(runStepOptions);
  const result = await runPrompt({
    cwd: effectiveCwd,
    repositoryPolicyScope:
      runStepOptions.target?.scope === 'global' ||
      runStepOptions.scope === 'global'
        ? { kind: 'rootless' }
        : executionCheckoutRoot == null
          ? undefined
          : { kind: 'checkout', root: executionCheckoutRoot },
    prompt,
    environment: { ...runStepOptions.env, ...runStepOptions.secretEnv },
    systemPrompt: inputValues.system_prompt,
    schema,
    resumeSessionId,
    model: resolvedModel,
    ...((harness === 'antigravity' ||
      harness === 'opencode' ||
      harness === 'copilot') &&
    options.thinkingLevel !== undefined
      ? { thinkingLevel: options.thinkingLevel }
      : {}),
    totalTimeoutMs:
      options.timeoutMs ?? runStepOptions.step.timeout_minutes * 60_000,
    permissionPreset,
    pluginSelections: pluginCollectionRuntime.selections,
    packageOverlay: runStepOptions.pipelinePackageOverlay,
    projectId: runStepOptions.projectId,
    ...(harness === 'opencode'
      ? {
          worktreeId: runStepOptions.worktreeId,
          executionContext: runStepOptions.executionContext,
          ...(ledgerAttempt
            ? { ledgerAttemptKey: ledgerAttempt.attemptKey }
            : {}),
        }
      : {}),
    executionsDir: runStepOptions.runtime.executionsDir,
    executionId: runStepOptions.executionId,
    jobId: runStepOptions.jobId,
    stepId,
    attempt,
    childId: runStepOptions.childId,
    signal: runStepOptions.signal,
    secretValues: transcriptSecretValues,
    ...(runStepOptions.secretEnv && { secretEnv: runStepOptions.secretEnv }),
    onTranscriptLine: (line) => {
      streamedTranscriptLength += line.length + 1;
      try {
        const redacted = `${redactSerializedJsonLine(line, transcriptSecretValues)}\n`;
        const logPosition = transcriptLog.append(redacted);
        try {
          transcriptLog.emit(redacted, logPosition);
        } catch {}
      } catch (error) {
        transcriptFailure ??=
          error instanceof Error ? error : new Error(String(error));
      }
    },
  });
  options.onRunnerResult?.(result);
  return finishHostRunnerStep({
    runStepOptions,
    result,
    resolvedModel,
    streamedTranscriptLength,
    transcriptFailure: () => transcriptFailure,
    transcriptLog,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    secretValues: transcriptSecretValues,
  });
}

async function maybeRunHostHelperModelTurn(options: {
  runStepOptions: RunStepOptions;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  ledgerAttempt?: PipelineLedgerAttempt | null;
}): Promise<
  | { kind: 'done'; result: StepResult }
  | {
      kind: 'ready';
      resultFile: string;
      deadlineAt: number;
      aiCredits: Awaited<ReturnType<typeof resolveActionAiCreditsEnv>>;
    }
  | null
> {
  const { runStepOptions, inputValues, tempDir, effectiveCwd } = options;
  const uses = runStepOptions.step.uses;
  if (!uses || !HOST_HELPER_MODEL_ACTIONS.has(uses)) return null;
  const resolvedModel = resolveExplicitAgentModel(inputValues.model);
  if (!resolvedModel) return null;
  const harness = getExecutionHarnessForModel(resolvedModel);
  if (!isAccountProviderHarness(harness) && harness !== 'codex') return null;
  const strategy =
    uses === 'builtin/condenser'
      ? parseCondenseStrategy(inputValues.strategy)
      : undefined;
  if (strategy !== undefined && !condenserUsesModel(strategy)) return null;
  parseMaxTurns(inputValues.max_turns);
  const textFile = inputValues.text_file;
  const text =
    textFile && textFile.trim().length > 0
      ? await fsp.readFile(path.resolve(effectiveCwd, textFile), 'utf8')
      : (inputValues.text ?? '');
  const actionName = uses === 'builtin/router' ? 'router' : 'condenser';
  if (!text.trim())
    throw new Error(`${actionName} requires a non-empty text or text_file`);
  let request: { prompt: string; schema?: Record<string, unknown> };
  if (strategy === undefined) {
    request = buildRouterModelRequest({
      text,
      routes: parseRouterRoutes(inputValues.routes),
      criteria: inputValues.criteria,
    });
  } else {
    const structured = strategy === 'structured-summary';
    request = buildCondenserModelRequest({
      text,
      maxChars: parseCondenseMaxChars(inputValues.max_chars),
      structured,
      ...(structured
        ? {
            schema: parseStructuredSchema(
              inputValues.structured_output_schema ??
                DEFAULT_CONDENSER_SCHEMA_TEXT,
            ),
          }
        : {}),
    });
  }
  const schema = request.schema
    ? parseStructuredSchema(JSON.stringify(request.schema))
    : undefined;
  const parsedPreset = parsePermissionPreset(inputValues.permission_preset);
  if (harness === 'codex' && parsedPreset === 'none') {
    const authored = runStepOptions.step.with?.permission_preset;
    if (
      authored !== undefined &&
      authored !== null &&
      String(authored).trim() === 'none'
    )
      throw new Error(CODEX_NONE_PRESET_REFUSAL);
  }
  const permissionPreset =
    parsedPreset === 'none' && harness !== 'codex' ? 'none' : 'read_only';
  const deadlineAt = Date.now() + runStepOptions.step.timeout_minutes * 60_000;
  let runnerResult: CodexPromptRunnerResult | undefined;
  let codexRouting:
    | {
        aiCreditsRouted: boolean;
        modelGatewayRouted: boolean;
        accountProxyRouted: boolean;
        accountProxyConnectionId: string | undefined;
        secretValues: readonly string[];
      }
    | undefined;
  let result: StepResult;
  if (harness === 'codex') {
    const runner = runStepOptions.runtime.codexPromptRunner;
    if (!runner)
      throw new Error(
        'Codex pipeline actions require a host Codex runtime; no runner was configured.',
      );
    result = await runCodexTurn({
      ...options,
      runner,
      resolvedModel,
      prompt: request.prompt,
      schema,
      permissionPreset,
      fastMode: resolveCodexStepFastMode(
        inputValues.fast_mode,
        runStepOptions.modelConfig,
      ),
      resumeSessionId: undefined,
      systemPrompt: inputValues.system_prompt,
      thinkingLevel: undefined,
      ledgerAttempt: null,
      onRunnerResult: (value, invocation) => {
        runnerResult = value;
        codexRouting = {
          aiCreditsRouted: value.aiCreditsRouted === true,
          modelGatewayRouted: value.modelGatewayRouted === true,
          ...invocation,
        };
      },
    });
  } else {
    result = await runAccountProviderTurn({
      ...options,
      harness,
      resolvedModel,
      prompt: request.prompt,
      schema,
      permissionPreset,
      onRunnerResult: (value) => {
        runnerResult = value;
      },
    });
  }
  if (result.status !== 'success') return { kind: 'done', result };
  if (runnerResult?.status !== 'success')
    throw new Error(`${actionName} did not receive a model result.`);
  const secretValues =
    codexRouting?.secretValues ?? runSecretValues(runStepOptions);
  const resultFile = path.join(tempDir, 'host-helper-model-result.json');
  await fsp.writeFile(
    resultFile,
    `${JSON.stringify({
      version: 1,
      rawText: redactWorkerSecretValues(runnerResult.rawText, secretValues),
      ...(runnerResult.structured !== undefined
        ? {
            structured: redactWorkerStructuredValue(
              runnerResult.structured,
              secretValues,
            ),
          }
        : {}),
    })}\n`,
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );
  return {
    kind: 'ready',
    resultFile,
    deadlineAt,
    aiCredits: codexRouting
      ? {
          ...hostHelperNoAiCredits(),
          routed: codexRouting.aiCreditsRouted,
          modelGatewayRouted: codexRouting.modelGatewayRouted,
          accountProxyRouted: codexRouting.accountProxyRouted,
          ...(codexRouting.accountProxyConnectionId !== undefined
            ? {
                accountProxyConnectionId: codexRouting.accountProxyConnectionId,
              }
            : {}),
        }
      : hostHelperNoAiCredits(),
  };
}

function resolveHostHelperBatch(
  uses: string | undefined,
  policyProbes: readonly ModelPolicyProbe[],
): { model: string; harness: AccountProviderHarness | 'codex' } | null {
  const modelInput = uses ? HOST_HELPER_BATCH_ACTIONS.get(uses) : undefined;
  if (!modelInput) return null;
  const probe = policyProbes.find(
    (candidate) => candidate.input === modelInput,
  );
  if (!probe) return null;
  const model = resolveModelAlias(probe.probeModel);
  const harness = getExecutionHarnessForModel(model);
  if (harness !== 'codex' && !isAccountProviderHarness(harness)) return null;
  return { model, harness };
}

class HostHelperPrepareError extends Error {
  readonly failureOrigin: unknown;
  readonly failureCode: unknown;

  constructor(
    message: string,
    prepared: Pick<CompletedProcessResult, 'failure_origin' | 'failure_code'>,
  ) {
    super(message);
    this.failureOrigin = prepared.failure_origin;
    this.failureCode = prepared.failure_code;
  }
}

async function runHostHelperBatch(options: {
  runStepOptions: RunStepOptions;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    selections?: ChatTabPluginSelections;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  batch: { model: string; harness: AccountProviderHarness | 'codex' };
  processSpec: ProcessSpec;
  runtimeEnv: Record<string, string>;
  secretValues: readonly string[];
  deadlineAt: number;
}): Promise<
  | { kind: 'done'; result: StepResult }
  | {
      kind: 'ready';
      resultsFile: string;
      aiCredits: Awaited<ReturnType<typeof resolveActionAiCreditsEnv>>;
    }
> {
  const { runStepOptions, tempDir, batch, deadlineAt } = options;
  const turnInputValues = Object.fromEntries(
    Object.entries(options.inputValues).filter(
      ([key]) => key !== 'system_prompt',
    ),
  );
  const stepTimeoutMs = runStepOptions.step.timeout_minutes * 60_000;
  const remainingMs = (): number => deadlineAt - Date.now();
  const prepareFile = path.join(tempDir, 'host-helper-requests.json');
  const prepareEnv = { ...options.runtimeEnv };
  setBrandEnv(prepareEnv, HOST_HELPER_PREPARE_ENV, prepareFile);
  if (remainingMs() <= 0) throw new Error(stepTimedOutMessage(stepTimeoutMs));
  const prepareTimeoutMs = remainingMs();
  const prepareLog = path.join(tempDir, 'host-helper-prepare.log');
  const prepared = await runSpawnedProcess(options.processSpec, {
    cwd: options.effectiveCwd,
    env: prepareEnv,
    runtime: runStepOptions.runtime,
    signal: runStepOptions.signal,
    timeout_minutes: prepareTimeoutMs / 60_000,
    logFile: prepareLog,
    outputFile: path.join(tempDir, 'host-helper-prepare-output'),
    envFile: path.join(tempDir, 'host-helper-prepare-env'),
    secretValues: [...options.secretValues],
    resource: {
      executionId: runStepOptions.executionId,
      pipelineId: runStepOptions.pipelineId,
      pipelineName: runStepOptions.pipelineName,
      jobId: runStepOptions.jobId,
      stepId: options.stepId,
      attempt: options.attempt,
      iteration: options.iteration,
      childId: runStepOptions.childId,
      label: `${runStepOptions.jobId} / ${options.stepId} (prepare)`,
    },
  });
  if (runStepOptions.signal.aborted) throw new Error('The step was cancelled.');
  if (prepared.status !== 'success') {
    await fsp
      .readFile(prepareLog, 'utf8')
      .then((text) => fsp.appendFile(options.logFile, text, 'utf8'))
      .catch(() => undefined);
    if (prepared.error === stepTimedOutMessage(prepareTimeoutMs))
      throw new Error(stepTimedOutMessage(stepTimeoutMs));
    throw new HostHelperPrepareError(
      `The helper could not prepare its model requests: ${prepared.error ?? 'the action failed.'}`,
      prepared,
    );
  }
  const prepareText = await fsp.readFile(prepareFile, 'utf8');
  const requests = parseHostHelperBatchRequests(prepareText);
  const targets = parseHostHelperPreparedTargets(prepareText);
  const results: Array<{
    digest: string;
    rawText: string;
    structured?: unknown;
  }> = [];
  const routing = {
    aiCreditsRouted: false,
    modelGatewayRouted: false,
    accountProxyRouted: false,
  };
  let accountProxyConnectionId: string | undefined;
  const routingOutputs = (): Record<string, string> => ({
    ...(routing.aiCreditsRouted
      ? { [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true' }
      : {}),
    ...(routing.modelGatewayRouted
      ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
      : {}),
    ...(routing.accountProxyRouted
      ? accountProxyRouteOutputs(
          buildStepAiCreditsRoutingContext(runStepOptions).routeSessionId,
        )
      : {}),
  });
  const resultsFile = path.join(tempDir, 'host-helper-results.json');
  try {
    for (const [index, request] of requests.entries()) {
      if (runStepOptions.signal.aborted)
        throw new Error('The step was cancelled.');
      if (remainingMs() <= 0)
        throw new Error(stepTimedOutMessage(stepTimeoutMs));
      const schema = parseStructuredSchema(JSON.stringify(request.schema));
      let runnerResult: CodexPromptRunnerResult | undefined;
      let turnSecretValues: readonly string[] | undefined;
      let result: StepResult;
      if (batch.harness === 'codex') {
        const runner = runStepOptions.runtime.codexPromptRunner;
        if (!runner)
          throw new Error(
            'Codex pipeline actions require a host Codex runtime; no runner was configured.',
          );
        result = await runCodexTurn({
          ...options,
          runner,
          resolvedModel: batch.model,
          prompt: request.userMessage,
          systemPrompt: request.systemPrompt,
          schema,
          permissionPreset: 'read_only',
          fastMode: resolveCodexStepFastMode(
            undefined,
            runStepOptions.modelConfig,
          ),
          resumeSessionId: undefined,
          thinkingLevel: undefined,
          ledgerAttempt: null,
          appendTranscript: index > 0,
          timeoutMs: remainingMs(),
          onRunnerResult: (value, invocation) => {
            runnerResult = value;
            turnSecretValues = invocation.secretValues;
            routing.aiCreditsRouted ||= value.aiCreditsRouted === true;
            routing.modelGatewayRouted ||= value.modelGatewayRouted === true;
            routing.accountProxyRouted ||= invocation.accountProxyRouted;
            accountProxyConnectionId ??= invocation.accountProxyConnectionId;
          },
        });
      } else {
        result = await runAccountProviderTurn({
          ...options,
          inputValues: turnInputValues,
          harness: batch.harness,
          resolvedModel: batch.model,
          prompt: `${request.systemPrompt}\n\n${request.userMessage}`,
          schema,
          permissionPreset: 'read_only',
          appendTranscript: index > 0,
          timeoutMs: remainingMs(),
          ledgerAttempt: null,
          onRunnerResult: (value) => {
            runnerResult = value;
          },
        });
      }
      if (result.status !== 'success')
        return {
          kind: 'done',
          result: {
            ...result,
            outputs: { ...result.outputs, ...routingOutputs() },
          },
        };
      if (runnerResult?.status !== 'success')
        throw new Error('The helper did not receive a model result.');
      const secretValues = turnSecretValues ?? runSecretValues(runStepOptions);
      results.push({
        digest: request.digest,
        rawText: redactWorkerSecretValues(runnerResult.rawText, secretValues),
        ...(runnerResult.structured !== undefined
          ? {
              structured: redactWorkerStructuredValue(
                runnerResult.structured,
                secretValues,
              ),
            }
          : {}),
      });
    }
    if (runStepOptions.signal.aborted)
      throw new Error('The step was cancelled.');
    if (remainingMs() <= 0) throw new Error(stepTimedOutMessage(stepTimeoutMs));
    if (remainingMs() < HOST_HELPER_APPLY_MIN_MS)
      throw new Error(
        `Less than ${String(HOST_HELPER_APPLY_MIN_MS / 1000)} seconds of the step's timeout were left after the model turns, so nothing was committed, pushed or created. Raise the step's timeout_minutes, then run it again.`,
      );
    await fsp.writeFile(
      resultsFile,
      `${JSON.stringify({ version: 1, results, targets })}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    const routed = routingOutputs();
    if (Object.keys(routed).length === 0) throw error;
    const cancelled = runStepOptions.signal.aborted;
    return {
      kind: 'done',
      result: createStepResult({
        status: cancelled ? 'cancelled' : 'failure',
        conclusion: cancelled ? 'cancelled' : 'failure',
        outcome: cancelled ? 'cancelled' : 'failure',
        ...options.logMetadata,
        started_at: options.startedAt,
        completed_at: new Date().toISOString(),
        error: String(error),
        log_file: options.logFile,
        outputs: routed,
      }),
    };
  }
  return {
    kind: 'ready',
    resultsFile,
    aiCredits: {
      ...hostHelperNoAiCredits(),
      routed: routing.aiCreditsRouted,
      modelGatewayRouted: routing.modelGatewayRouted,
      accountProxyRouted: routing.accountProxyRouted,
      ...(accountProxyConnectionId !== undefined
        ? { accountProxyConnectionId }
        : {}),
    },
  };
}

async function maybeRunAgentPromptWorker(options: {
  action: ResolvedActionRuntime;
  accountProxyRouted?: boolean;
  accountProxyConnectionId?: string;
  runStepOptions: RunStepOptions;
  inputValues: Record<string, string>;
  pluginCollectionRuntime: {
    env: Record<string, string>;
    mcpServers: Record<string, unknown>;
    hasLocalClaudePlugins: boolean;
    selections?: ChatTabPluginSelections;
    claudeModAdmission?: ClaudeModAdmissionLaunch;
  };
  effectiveCwd: string;
  tempDir: string;
  logFile: string;
  startedAt: string;
  stepId: string;
  attempt: number;
  iteration: number;
  logMetadata: StepLogMetadata;
  claudeEnvOverride?: Record<string, string>;
  aiCreditsRouteSessionId?: string;
  secretValues?: readonly string[];
  ledgerAttempt?: PipelineLedgerAttempt | null;
}): Promise<StepResult | null> {
  const {
    runStepOptions,
    inputValues,
    pluginCollectionRuntime,
    effectiveCwd,
    tempDir,
    logFile,
    startedAt,
    stepId,
    attempt,
    iteration,
    logMetadata,
    claudeEnvOverride,
    aiCreditsRouteSessionId,
    secretValues = [],
    ledgerAttempt,
  } = options;
  const isResume = runStepOptions.step.uses === 'builtin/agent-resume';
  if (
    (runStepOptions.step.uses !== 'builtin/agent-prompt' && !isResume) ||
    !runStepOptions.agentTerminalMode ||
    !runStepOptions.runtime.agentPromptWorker
  ) {
    return null;
  }
  const resolvedModel = resolveExplicitAgentModel(inputValues.model);
  if (
    resolvedModel &&
    (recoveryCheckpointForStep(runStepOptions)?.harness ??
      getExecutionHarnessForModel(resolvedModel)) !== 'claude'
  ) {
    return null;
  }
  const rawSessionId =
    isResume && typeof inputValues.session_id === 'string'
      ? inputValues.session_id.trim()
      : '';
  const resumeSessionId = rawSessionId.length > 0 ? rawSessionId : undefined;
  if (isResume && !resumeSessionId) {
    return null;
  }
  if (pluginCollectionRuntime.hasLocalClaudePlugins) {
    return null;
  }
  if (runStepOptions.signal.aborted) {
    return createStepResult({
      ...logMetadata,
      status: 'cancelled',
      conclusion: 'cancelled',
      outcome: 'cancelled',
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      outputs: {},
      dynamic_env: {},
      log_file: logFile,
      agentTerminalMode: true,
    });
  }

  const schema = parseStructuredSchema(inputValues.structured_output_schema);
  const requestedMaxTurns = parseMaxTurns(inputValues.max_turns);
  const maxTurns = schema ? Math.max(requestedMaxTurns, 2) : requestedMaxTurns;
  const thinkingLevel = parseThinkingEffort(inputValues.thinking_effort);
  const settingSources = parseSettingSources(inputValues.setting_sources);
  const permissionPreset = parsePermissionPreset(inputValues.permission_preset);
  validateStructuredOutputInputs(permissionPreset, schema);
  const prompt = applyPlanPromptRequirement(
    await resolvePrompt({
      prompt: inputValues.prompt,
      promptFile: inputValues.prompt_file,
    }),
    permissionPreset,
  );
  const result = await runStepOptions.runtime.agentPromptWorker.runAgentPrompt({
    cwd: effectiveCwd,
    prompt,
    systemPrompt: isResume
      ? inputValues.system_prompt
      : appendPipelineLedgerInstructions(
          appendUserOverallPreferencesBlock(
            inputValues.system_prompt,
            buildPipelineGlobalInstructionsBlock(
              getBrandEnv(
                runStepOptions.env,
                'PREF_GLOBAL_INSTRUCTIONS_PIPELINES',
              ),
              {
                harness: resolvedModel
                  ? (getProviderForModel(resolvedModel) ?? 'claude')
                  : 'claude',
                model: resolvedModel ?? '',
              },
            ),
          ),
          ledgerAttempt,
        ),
    schema,
    resumeSessionId,
    model: resolvedModel,
    thinkingLevel,
    permission: mapWorkerPermission(permissionPreset, schema !== undefined),
    approvalMode: permissionPreset === 'dangerous_all' ? 'full-access' : 'auto',
    settingSources,
    maxTurns,
    mcpServers: pluginCollectionRuntime.mcpServers,
    claudeEnvOverride,
    ...(ledgerAttempt ? { ledgerAttemptKey: ledgerAttempt.attemptKey } : {}),
    aiCreditsRouteSessionId,
    projectId: runStepOptions.projectId,
    worktreeId: runStepOptions.worktreeId,
    executionId: runStepOptions.executionId,
    jobId: runStepOptions.jobId,
    stepId,
    attempt,
    childId: runStepOptions.childId,
    stepLabel: runStepOptions.step.name ?? stepId,
    signal: runStepOptions.signal,
    linkTarget: {
      page: 'pipelines',
      kind: 'pipeline-execution',
      projectId: runStepOptions.projectId,
      worktreeId: runStepOptions.worktreeId,
      pipelineExecutionId: runStepOptions.executionId,
    },
    onWorkerStarted: async (workerId) => {
      await runStepOptions.onRunningStepPatch?.(stepId, {
        workerId,
        agentTerminalMode: true,
        workerQueued: false,
      });
    },
    onWorkerQueued: async (workerId) => {
      await runStepOptions.onRunningStepPatch?.(stepId, {
        workerId,
        agentTerminalMode: true,
        workerQueued: true,
      });
    },
  });
  const transcriptWorkerLines = result.transcript.split('\n');
  const redactedTranscript = transcriptWorkerLines
    .map((line, index) =>
      index === transcriptWorkerLines.length - 1 && line.length === 0
        ? line
        : redactSerializedJsonLine(line, secretValues),
    )
    .join('\n');
  const recovery = runStepOptions.recovery ?? 0;
  const workerOutputIdentity = {
    executionId: runStepOptions.executionId,
    jobId: runStepOptions.jobId,
    jobName: runStepOptions.jobName ?? runStepOptions.jobId,
    stepId,
    stepName: runStepOptions.step.name ?? stepId,
    attempt,
    iteration,
    ...(recovery > 0 ? { recovery } : {}),
  };
  if (result.status !== 'success') {
    invalidateStepLogGeneration(logFile);
    await fsp.writeFile(logFile, redactedTranscript, 'utf8');
    const logPosition = commitWholeStepLog(logFile, redactedTranscript);
    if (redactedTranscript.length > 0) {
      runStepOptions.onStepOutput?.({
        ...workerOutputIdentity,
        stream: 'stdout',
        data: redactedTranscript,
        logPosition,
      });
    }
    const redactedFailureMessage = redactWorkerSecretValues(
      result.failure.message,
      secretValues,
    );
    if (
      result.status === 'cancelled' &&
      !isShutdownSignal(runStepOptions.signal)
    ) {
      return createStepResult({
        ...logMetadata,
        status: 'cancelled',
        conclusion: 'cancelled',
        outcome: 'cancelled',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        error: redactedFailureMessage,
        log_file: logFile,
        agentTerminalMode: true,
        workerId: result.workerId,
      });
    }
    const metadataFile = path.join(tempDir, 'agent-failure.json');
    const redactedClassification = result.failure.classification
      ? {
          ...result.failure.classification,
          diagnostic_message: redactWorkerSecretValues(
            result.failure.classification.diagnostic_message,
            secretValues,
          ),
        }
      : undefined;
    const metadata = {
      ...result.failure,
      message: redactedFailureMessage,
      ...(redactedClassification
        ? { classification: redactedClassification }
        : {}),
      transcript_file: logFile,
    };
    await fsp.writeFile(
      metadataFile,
      `${JSON.stringify(metadata, null, 2)}\n`,
      'utf8',
    );
    const failedResult: CompletedProcessResult = {
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      exit_code: 1,
      error: redactedFailureMessage,
      outputs: {
        agent_failure_metadata_file: metadataFile,
        agent_failure_transcript_file: logFile,
      },
      dynamic_env: {},
      log_file: logFile,
    };
    const recoveryResult = await buildAgentRecoveryStepResult({
      result: failedResult,
      shutdown: isShutdownSignal(runStepOptions.signal),
      step: runStepOptions.step,
      tempDir,
      executionDir: path.join(
        runStepOptions.runtime.executionsDir,
        runStepOptions.executionId,
      ),
      attempt,
      iteration: runStepOptions.iteration ?? 1,
      jobId: runStepOptions.jobId,
      stepId,
      model: logMetadata.agent_model,
      childId: runStepOptions.childId,
      priorAgentActivity:
        recoveryCheckpointForStep(runStepOptions)?.had_agent_activity === true,
      accountProxyRouted: options.accountProxyRouted === true,
      accountProxyConnectionId: options.accountProxyConnectionId,
    });
    const publicOutputs = sanitizeAgentFailureOutputKeys(failedResult.outputs);
    return createStepResult({
      ...failedResult,
      ...(recoveryResult ?? {}),
      outputs: recoveryResult?.outputs ?? publicOutputs,
      ...logMetadata,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      agentTerminalMode: true,
      workerId: result.workerId,
    });
  }
  const redactedWorkerRawText = redactWorkerSecretValues(
    result.rawText,
    secretValues,
  );
  invalidateStepLogGeneration(logFile);
  const outputs = await writeWorkerAgentOutputs({
    tempDir,
    logFile,
    sessionId: result.sessionId,
    transcript: redactedTranscript,
    rawText: redactedWorkerRawText,
    textResponse: redactNormalizedText(result.rawText, secretValues),
    structured: redactWorkerStructuredValue(result.structured, secretValues),
    proposedPlan:
      result.proposedPlan === undefined
        ? undefined
        : redactWorkerSecretValues(result.proposedPlan, secretValues),
  });
  const transcriptPosition = commitWholeStepLog(logFile, redactedTranscript);
  if (redactedTranscript.length > 0) {
    runStepOptions.onStepOutput?.({
      ...workerOutputIdentity,
      stream: 'stdout',
      data: redactedTranscript,
      logPosition: transcriptPosition,
    });
  }
  if ((result.projectedMessages?.length ?? 0) > 0) {
    const redactedProjectedMessages = redactWorkerStructuredValue(
      result.projectedMessages,
      secretValues,
    );
    runStepOptions.onStepOutput?.({
      ...workerOutputIdentity,
      stream: 'stdout',
      data: `${JSON.stringify({
        type: 'claude_terminal_projected_messages',
        messages: redactedProjectedMessages,
      })}\n`,
    });
  }
  return createStepResult({
    ...logMetadata,
    status: 'success',
    conclusion: 'success',
    outcome: 'success',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    outputs,
    dynamic_env: {},
    log_file: logFile,
    agentTerminalMode: true,
    workerId: result.workerId,
  });
}

function resolveStepLogMetadata(
  step: NormalizedStep,
  action?: ResolvedActionRuntime,
  resolvedInputValues?: Record<string, string>,
  selectedModelOverride?: string,
  modelAliasName?: string,
  modelAliasPluginCollectionIds?: string[],
): StepLogMetadata {
  const logFormatHint =
    step.log_format_hint ?? action?.definition.log_format_hint;
  if (logFormatHint === undefined) {
    return {};
  }

  if (step.uses && FANOUT_AGENT_ACTIONS.has(step.uses)) {
    return {};
  }

  const metadata: StepLogMetadata = {
    log_format_hint: logFormatHint,
  };

  if (logFormatHint !== 'agent' || !step.uses || !action) {
    return metadata;
  }

  const inputValues = resolvedInputValues ?? resolveActionInputs(action, step);
  if (MODEL_AWARE_AGENT_ACTIONS.has(step.uses)) {
    const agentModel = resolveExplicitAgentModel(inputValues.model);
    if (agentModel !== undefined) {
      metadata.agent_model = selectedModelOverride ?? agentModel;
      if (selectedModelOverride && selectedModelOverride !== agentModel) {
        metadata.agent_runtime_model = agentModel;
      }
      const source = getModelSource(agentModel);
      metadata.agent_provider =
        source === 'ollama'
          ? 'ollama'
          : source === 'codex-managed'
            ? 'codex'
            : source === 'claude-managed'
              ? 'claude'
              : getProviderForModel(agentModel);
      const executionHarness = getExecutionHarnessForModel(agentModel);
      metadata.agent_harness = isNativeOnlyHarness(executionHarness)
        ? executionHarness
        : requireHeadlessHarness(executionHarness);
      if (selectedModelOverride && modelAliasName) {
        metadata.model_alias = selectedModelOverride;
        metadata.model_alias_name = modelAliasName;
        if (modelAliasPluginCollectionIds?.length) {
          metadata.model_alias_plugin_collection_ids =
            modelAliasPluginCollectionIds;
        }
      }
    }
    if (metadata.agent_provider === 'codex' && inputValues.fast_mode?.trim()) {
      metadata.agent_model_config = {
        fastMode: parseBooleanInput(inputValues.fast_mode, 'fast_mode', false),
      };
    }
    return metadata;
  }

  if (CLAUDE_ONLY_AGENT_ACTIONS.has(step.uses)) {
    const helperModel = HOST_HELPER_MODEL_ACTIONS.has(step.uses)
      ? resolveExplicitAgentModel(inputValues.model)
      : undefined;
    const helperHarness = helperModel
      ? getExecutionHarnessForModel(helperModel)
      : undefined;
    if (
      helperModel &&
      (isAccountProviderHarness(helperHarness) || helperHarness === 'codex')
    ) {
      metadata.agent_model = helperModel;
      metadata.agent_provider = getProviderForModel(helperModel);
      metadata.agent_harness = helperHarness;
      if (helperHarness === 'codex' && inputValues.fast_mode?.trim()) {
        metadata.agent_model_config = {
          fastMode: parseBooleanInput(
            inputValues.fast_mode,
            'fast_mode',
            false,
          ),
        };
      }
    } else {
      metadata.agent_provider = 'claude';
      metadata.agent_harness = 'claude';
    }
  }

  return metadata;
}

async function resolveActionOllamaEnv(
  step: NormalizedStep,
  action: ResolvedActionRuntime | undefined,
  runtime: ExecutionRuntime,
  resolvedInputValues?: Record<string, string>,
  capturedHarness?: ModelHarness,
): Promise<Record<string, string>> {
  if (!action || !step.uses || !MODEL_AWARE_AGENT_ACTIONS.has(step.uses)) {
    return {};
  }

  const inputValues = resolvedInputValues ?? resolveActionInputs(action, step);
  const agentModel = resolveExplicitAgentModel(inputValues.model);
  if (!agentModel || getModelSource(agentModel) !== 'ollama') {
    return {};
  }
  const harness = capturedHarness ?? getExecutionHarnessForModel(agentModel);
  if (harness !== 'claude') {
    return {};
  }

  if (runtime.resolveModelHarnessInvocation) {
    const invocation = await runtime.resolveModelHarnessInvocation(agentModel, {
      harness,
    });
    return invocation.envOverride ?? {};
  }

  const resolveInvocation =
    runtime.resolveClaudeCompatibleInvocation ??
    resolveSharedClaudeCompatibleInvocation;
  const invocation = await resolveInvocation(agentModel, {
    ensureRunningReason: 'pipeline',
    assertInstalled: true,
  });
  return invocation.envOverride ?? {};
}

export function buildAiCreditsActionEnv(
  override: PipelineAiCreditsRoutingOverride,
): { env: Record<string, string>; secretValues: string[] } {
  const env: Record<string, string> = { ...override.env };
  setBrandEnv(env, 'AI_CREDITS_MODEL', override.model);
  if (override.provider === 'codex' && override.codexConfig) {
    setBrandEnv(
      env,
      'AI_CREDITS_CODEX_CONFIG',
      JSON.stringify(override.codexConfig),
    );
  }
  return { env, secretValues: getSecretValues(override.env) };
}

const UNATTENDED_INITIATION_SOURCES: ReadonlySet<string> = new Set([
  'automation',
  'hook',
]);

function buildStepAiCreditsRoutingContext(
  options: RunStepOptions,
): PipelineAiCreditsRoutingContext {
  const routeSessionId = `pipeline:${options.executionId}:${options.jobId}${options.childId ? `:${options.childId}` : ''}:${options.step.id}:${options.attempt ?? 1}:${options.iteration ?? 1}:${options.recovery ?? 0}`;
  return {
    ...(options.projectId !== undefined
      ? { workspaceId: options.projectId }
      : {}),
    ...(options.worktreeId !== undefined
      ? { worktreeId: options.worktreeId }
      : {}),
    allowNoNativeAuthFallback: !(
      options.initiationSource !== undefined &&
      UNATTENDED_INITIATION_SOURCES.has(options.initiationSource)
    ),
    routeSessionId,
    signal: options.signal,
    ...(options.step.uses && MODEL_AWARE_AGENT_ACTIONS.has(options.step.uses)
      ? { checkpointProxyQuota: true }
      : {}),
    ...(recoveryCheckpointForStep(options)?.account_proxy_connection_id
      ? {
          requiredAccountProxyConnectionId:
            recoveryCheckpointForStep(options)?.account_proxy_connection_id,
        }
      : {}),
    ...(options.executionContext !== undefined
      ? { executionContext: options.executionContext }
      : {}),
  };
}

function hostHelperNoAiCredits(): Awaited<
  ReturnType<typeof resolveActionAiCreditsEnv>
> {
  return {
    env: {},
    secretValues: [],
    routed: false,
    modelGatewayRouted: false,
    accountProxyRouted: false,
  };
}

export async function resolveActionAiCreditsEnv(
  step: NormalizedStep,
  action: ResolvedActionRuntime | undefined,
  runtime: ExecutionRuntime,
  resolvedInputValues?: Record<string, string>,
  context?: PipelineAiCreditsRoutingContext,
  capturedHarness?: 'claude' | 'codex',
  routingProbe?: ModelPolicyProbe,
): Promise<{
  env: Record<string, string>;
  secretValues: string[];
  routed: boolean;
  modelGatewayRouted: boolean;
  accountProxyRouted: boolean;
  accountProxyConnectionId?: string;
  model?: string;
  modelInput?: string;
}> {
  const empty: {
    env: Record<string, string>;
    secretValues: string[];
    routed: boolean;
    modelGatewayRouted: boolean;
    accountProxyRouted: boolean;
  } = {
    env: {},
    secretValues: [],
    routed: false,
    modelGatewayRouted: false,
    accountProxyRouted: false,
  };
  if (!action || !step.uses) {
    return empty;
  }
  const modelAware = MODEL_AWARE_AGENT_ACTIONS.has(step.uses);
  const directClaude = DIRECT_CLAUDE_PROVIDER_ACTIONS.has(step.uses);
  if (!modelAware && !directClaude) return empty;

  const inputValues = resolvedInputValues ?? resolveActionInputs(action, step);
  const agentModel =
    routingProbe?.probeModel ?? resolveExplicitAgentModel(inputValues.model);
  const gatewayOnly = agentModel ? isGatewayOnlyModel(agentModel) : false;
  const modelHarness = agentModel
    ? getExecutionHarnessForModel(agentModel)
    : undefined;
  if (
    directClaude &&
    (modelHarness === 'codex' || isNativeOnlyHarness(modelHarness))
  ) {
    const harnessLabel =
      modelHarness === 'codex'
        ? 'Codex'
        : modelHarness === 'antigravity'
          ? 'Google'
          : modelHarness === 'opencode'
            ? 'OpenCode'
            : modelHarness === 'copilot'
              ? 'Copilot'
              : 'Cursor';
    throw new Error(
      `Action "${step.uses}" runs directly on the Claude harness and cannot use the ${harnessLabel}-harness model "${agentModel}". Choose a Claude-harness model for this action.`,
    );
  }
  const provider = directClaude
    ? 'claude'
    : (capturedHarness ??
      modelHarness ??
      (routingProbe?.source === 'provider-default' ? 'claude' : undefined));
  if (provider === 'opencode' && runtime.opencodePromptRunner) return empty;
  if (!runtime.resolveAiCreditsRouting) {
    if (gatewayOnly) {
      throw new Error(
        `Model "${agentModel}" requires AI Credits, but this runtime cannot route AI Credits requests.`,
      );
    }
    return empty;
  }
  if (!provider) {
    return empty;
  }
  if (isNativeOnlyHarness(provider)) {
    return empty;
  }
  const override = await runtime.resolveAiCreditsRouting(
    agentModel,
    requireHeadlessHarness(provider),
    context,
  );
  if (!override) {
    if (gatewayOnly) {
      throw new Error(
        `Model "${agentModel}" requires AI Credits, but no usable AI Credits route is available.`,
      );
    }
    return empty;
  }
  if (override.accountProxyRouted) {
    return {
      ...empty,
      env: { ...override.env },
      secretValues: getSecretValues(override.env),
      accountProxyRouted: true,
      accountProxyConnectionId: override.accountProxyConnectionId,
    };
  }
  const resolved = buildAiCreditsActionEnv(override);
  const routeThinkingLevels = getConfiguredSupportedThinkingLevelsMap();
  const effectiveModel = agentModel ?? override.model;
  routeThinkingLevels[effectiveModel] = [
    ...getEffectiveSupportedThinkingLevelsForModel(
      effectiveModel,
      true,
      provider,
    ),
  ];
  setBrandEnv(
    resolved.env,
    'MODEL_THINKING_LEVELS',
    JSON.stringify(routeThinkingLevels),
  );
  return {
    ...resolved,
    routed: true,
    modelGatewayRouted: override.modelGatewayRouted === true,
    accountProxyRouted: false,
    model: override.model,
    ...(directClaude && routingProbe ? { modelInput: routingProbe.input } : {}),
  };
}

function buildModelAliasDiagnosticEnv(
  resolvedInputs: ResolvedPipelineModelInputs,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (resolvedInputs.selectedModel) {
    setBrandEnv(env, 'PIPELINE_SELECTED_MODEL', resolvedInputs.selectedModel);
  }
  if (resolvedInputs.runtimeModel) {
    setBrandEnv(env, 'PIPELINE_RUNTIME_MODEL', resolvedInputs.runtimeModel);
  }
  if (resolvedInputs.aliasId) {
    setBrandEnv(env, 'PIPELINE_MODEL_ALIAS', resolvedInputs.aliasId);
  }
  if (resolvedInputs.aliasPluginCollectionIds.length > 0) {
    setBrandEnv(
      env,
      'PIPELINE_MODEL_ALIAS_PLUGIN_COLLECTION_IDS',
      resolvedInputs.aliasPluginCollectionIds.join(','),
    );
  }
  return env;
}

async function runCompositeAction(
  action: ResolvedActionRuntime,
  options: RunStepOptions & {
    resolvedCwd: string;
    logFile: string;
    outputFile: string;
    envFile: string;
    logMetadata: StepLogMetadata;
  },
): Promise<StepResult> {
  const startedAt = new Date().toISOString();
  const inputValues = resolveActionInputs(action, options.step);
  const compositeRuns = action.definition.runs;
  if (compositeRuns.using !== 'composite') {
    throw new Error(`Action "${options.step.uses}" is not composite`);
  }
  const compositeEnv = cascadeEnv(options.env, inputsToEnv(inputValues), {
    ...buildStepManagedEnv({
      ACTION_PATH: action.actionDir,
      OUTPUT: options.outputFile,
      ENV: options.envFile,
    }),
    ...buildBundledBinaryEnv(),
    ...buildExecutionMetadataEnv(options),
    ...getRtkManagedEnv(),
  });

  const normalizedSteps = normalizeCompositeSteps(
    options.step,
    compositeRuns.steps,
  );
  const progress = openActionProgress(options, compositeRuns.steps);
  if (!progress)
    return {
      ...createStepResult({
        ...options.logMetadata,
        status: 'paused',
        started_at: startedAt,
        log_file: options.logFile,
      }),
      ...waitingStep(ACTION_CANNOT_CONTINUE, options),
    };
  const { steps: stepContext, dynamicEnv } = progress;
  const actionPath = options.actionPath ?? options.step.id;
  const earlierSteps = options.earlierSteps && [...options.earlierSteps];
  const noteEarlierStep = (stepId: string): void => {
    const outcome = stepContext[stepId]?.outcome;
    if (outcome === 'skipped') return;
    earlierSteps?.push({
      actionPath: `${actionPath}/${stepId}`,
      failed: outcome === 'failure',
    });
  };

  const buildCompositeOutputs = (): Record<string, string> =>
    Object.fromEntries(
      Object.entries(action.definition.outputs ?? {}).map(([name, output]) => [
        name,
        output.value
          ? interpolateKeptText(
              output.value,
              buildExpressionContext({
                env: cascadeEnv(compositeEnv, dynamicEnv),
                inputs: inputValues,
                steps: stepContext,
                job: options.jobContext,
                canopy: options.canopy,
                assets: buildExpressionAssets(
                  options.pipelineAssets?.asset_paths,
                ),
              }),
            )
          : '',
      ]),
    );

  for (const nestedStep of normalizedSteps) {
    if (progress.isFinished(nestedStep.id)) {
      noteEarlierStep(nestedStep.id);
      continue;
    }
    const expressionContext = buildExpressionContext({
      env: cascadeEnv(compositeEnv, dynamicEnv),
      inputs: inputValues,
      steps: stepContext,
      job: options.jobContext,
      canopy: options.canopy,
      assets: buildExpressionAssets(options.pipelineAssets?.asset_paths),
    });

    const shouldRun = evaluateCondition(nestedStep.if, expressionContext, {
      success: () =>
        Object.values(stepContext).every((step) => step.outcome !== 'failure'),
      failure: () =>
        Object.values(stepContext).some((step) => step.outcome === 'failure'),
      cancelled: () =>
        options.signal.aborted ||
        Object.values(stepContext).some(
          (step) => step.conclusion === 'cancelled',
        ),
      always: () => true,
    });

    if (!shouldRun) {
      stepContext[nestedStep.id] = {
        outputs: {},
        outcome: 'skipped',
        conclusion: 'skipped',
      };
      await fsp.appendFile(
        options.logFile,
        `[skip] ${nestedStep.id}\n`,
        'utf8',
      );
      continue;
    }

    const resolvedNestedStep = interpolateNormalizedStep(
      nestedStep,
      expressionContext,
    );

    await fsp.appendFile(options.logFile, `[run] ${nestedStep.id}\n`, 'utf8');
    const nestedResult = await runStep({
      ...options,
      ...progress.optionsFor(nestedStep.id),
      step: resolvedNestedStep,
      readChildInput: childStepInputReader(
        nestedStep,
        expressionContext,
        options.readChildInput,
      ),
      env: cascadeEnv(compositeEnv, dynamicEnv, resolvedNestedStep.env),
      parentStepId: `${options.step.id}/${nestedStep.id}`,
      actionPath: `${actionPath}/${nestedStep.id}`,
      earlierSteps,
      depth: (options.depth ?? 0) + 1,
      jobContext: options.jobContext,
    });

    stepContext[nestedStep.id] = {
      outputs: nestedResult.outputs,
      outcome: nestedResult.outcome,
      conclusion: nestedResult.conclusion,
    };
    noteEarlierStep(nestedStep.id);
    Object.assign(dynamicEnv, nestedResult.dynamic_env);

    if (nestedResult.status === 'paused') {
      const agentRecovery = nestedResult.agent_recovery
        ? {
            ...nestedResult.agent_recovery,
            had_agent_activity: false,
            strategy: 'restart_step' as const,
          }
        : undefined;
      if (agentRecovery) delete agentRecovery.session_id;
      const pauseReason = nestedResult.pause_reason
        ? {
            ...nestedResult.pause_reason,
            source: {
              ...nestedResult.pause_reason.source,
              step_id: options.step.id,
            },
          }
        : undefined;
      const paused = createStepResult({
        ...nestedResult,
        ...options.logMetadata,
        status: 'paused',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        outputs: buildCompositeOutputs(),
        dynamic_env: dynamicEnv,
        log_file: options.logFile,
        pause_reason: pauseReason,
        pause_reasons: pauseReason
          ? [pauseReason]
          : nestedResult.pause_reasons?.map((reason) => ({
              ...reason,
              source: { ...reason.source, step_id: options.step.id },
            })),
        agent_recovery: agentRecovery,
      });
      return nestedResult.pause_requested
        ? {
            ...paused,
            pause_requested: true,
            input_request: nestedResult.input_request,
          }
        : paused;
    }

    if (nestedResult.conclusion === 'cancelled') {
      return createStepResult({
        ...options.logMetadata,
        status: 'cancelled',
        conclusion: 'cancelled',
        outcome: 'cancelled',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        outputs: buildCompositeOutputs(),
        dynamic_env: dynamicEnv,
        log_file: options.logFile,
      });
    }

    if (nestedResult.outcome === 'failure' && !nestedStep.continue_on_error) {
      return createStepResult({
        ...options.logMetadata,
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        outputs: buildCompositeOutputs(),
        dynamic_env: dynamicEnv,
        error: nestedResult.error,
        failure_origin: nestedResult.failure_origin,
        failure_code: nestedResult.failure_code,
        bot_mode_block: nestedResult.bot_mode_block,
        credits_refusal: nestedResult.credits_refusal,
        failed_child_execution_id:
          nestedResult.failed_child_execution_id ??
          nestedResult.child_execution_id,
        log_file: options.logFile,
      });
    }

    if (
      nestedResult.conclusion === 'success' &&
      stepRequestedPause(nestedResult.outputs)
    ) {
      const inputRequestResult = extractInputRequest(nestedResult.outputs);
      const sanitizedOutputs = sanitizePauseControlOutputKeys(
        nestedResult.outputs,
      );
      stepContext[nestedStep.id] = {
        outputs: sanitizedOutputs,
        outcome: nestedResult.outcome,
        conclusion: nestedResult.conclusion,
      };

      if (inputRequestResult && 'error' in inputRequestResult) {
        return createStepResult({
          ...options.logMetadata,
          status: 'failure',
          conclusion: 'failure',
          outcome: 'failure',
          started_at: startedAt,
          completed_at: new Date().toISOString(),
          outputs: buildCompositeOutputs(),
          dynamic_env: dynamicEnv,
          error: inputRequestResult.error,
          log_file: options.logFile,
        });
      }

      return createStepResult({
        ...options.logMetadata,
        status: 'success',
        conclusion: 'success',
        outcome: 'success',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        outputs: {
          ...buildCompositeOutputs(),
          [PAUSE_OUTPUT_KEY]: 'true',
          ...(inputRequestResult
            ? {
                [INPUT_REQUEST_OUTPUT_KEY]: JSON.stringify(
                  inputRequestResult.request,
                ),
              }
            : {}),
        },
        dynamic_env: dynamicEnv,
        log_file: options.logFile,
      });
    }

    if (
      nestedResult.conclusion === 'success' &&
      stepRequestedRestart(nestedResult.outputs)
    ) {
      const sanitizedOutputs = sanitizeRestartOutputKeys(nestedResult.outputs);
      stepContext[nestedStep.id] = {
        outputs: sanitizedOutputs,
        outcome: nestedResult.outcome,
        conclusion: nestedResult.conclusion,
      };

      return createStepResult({
        ...options.logMetadata,
        status: 'success',
        conclusion: 'success',
        outcome: 'success',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        outputs: {
          ...buildCompositeOutputs(),
          [JOB_RESTART_OUTPUT_KEY]: 'true',
        },
        dynamic_env: dynamicEnv,
        log_file: options.logFile,
      });
    }

    await progress.save();
  }

  const outputs = buildCompositeOutputs();

  return createStepResult({
    ...options.logMetadata,
    status: 'success',
    conclusion: 'success',
    outcome: 'success',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    outputs,
    dynamic_env: dynamicEnv,
    log_file: options.logFile,
  });
}

interface StepLedgerState {
  attempt: PipelineLedgerAttempt | null;
  failureCode?: ReturnType<typeof executionFailureCode>;
  launchSecretsUnreadReason?: string;
  readonly launchSecretsUnread: Set<keyof typeof LAUNCH_SECRETS_UNREAD_NOTES>;
}

const LAUNCH_SECRETS_UNREAD_NOTES = {
  review_withheld: "This step couldn't post reviews.",
  text_unmasked: 'They may not be hidden in the text this step posted.',
  log_unmasked: 'They may not be hidden in this log.',
} as const;

export async function runStep(options: RunStepOptions): Promise<StepResult> {
  const ledger: StepLedgerState = {
    attempt: null,
    launchSecretsUnread: new Set(),
  };
  let result: StepResult | undefined;
  try {
    result = await runStepBody(options, ledger);
    if (ledger.failureCode !== undefined) {
      const code = ledger.failureCode;
      await fsp
        .appendFile(
          result.log_file ?? '',
          `[ledger] Couldn't open this step's Ledger tools (${code}). The step runs without them.\n`,
          'utf8',
        )
        .catch(() => {});
    }
    if (ledger.launchSecretsUnread.size > 0 && result.log_file) {
      await fsp
        .appendFile(
          result.log_file,
          `[secrets] Couldn't read the secrets an earlier agent step used. ${[...ledger.launchSecretsUnread].map((note) => LAUNCH_SECRETS_UNREAD_NOTES[note]).join(' ')}\n`,
          'utf8',
        )
        .catch((error: unknown) => {
          reportExecutionEngineError(options.runtime, error, 'launch_secrets');
        });
    }
    return ledger.attempt === null
      ? result
      : { ...result, ledger_agent_session_id: ledger.attempt.agentSessionId };
  } finally {
    ledger.attempt?.close(pipelineLedgerAttemptOutcome(result));
  }
}

async function recoverLaunchPlace(
  options: RunStepOptions,
  cwd: string,
  place: PipelineLaunchPlace,
): Promise<void> {
  const {
    admitDisplacedClaudeLaunch: admit,
    readAgentEnvironmentSecretValues,
  } = options.runtime;
  if (place.runtime === 'pipeline') {
    if (!readAgentEnvironmentSecretValues)
      throw new Error(
        `${BRAND.displayName} can't read the environment variables that step used here.`,
      );
    const values = await readAgentEnvironmentSecretValues(
      place.project_id === undefined ? {} : { projectId: place.project_id },
    );
    await options.launchSecrets.add(place, secretRedactionValues(values));
    return;
  }
  if (!admit)
    throw new DisplacedClaudeLaunchRefusedError(
      'host_gate_unavailable',
      'workflow_step',
    );
  const launch = await admit({
    site: 'workflow_step',
    ...(place.project_id !== undefined ? { projectId: place.project_id } : {}),
    ...(place.worktree_id !== undefined
      ? { worktreeId: place.worktree_id }
      : {}),
    cwd,
    fullAccess: true,
    inProcessToolGuard: false,
    executionId: options.executionId,
  });
  if (launch.projectId !== place.project_id)
    throw new DisplacedClaudeLaunchRefusedError(
      'host_gate_unavailable',
      'workflow_step',
    );
  const { values } = await readLaunchSecretValues(launch);
  await options.launchSecrets.add(place, values);
}

async function readUnreadLaunchSecrets(
  options: RunStepOptions,
  cwd: string,
): Promise<string | undefined> {
  const { launchSecrets, runtime, signal } = options;
  const reasons = await Promise.all(
    launchSecrets.unreadPlaces.map((place) =>
      untilCallAborted(recoverLaunchPlace(options, cwd, place), signal).then(
        () => undefined,
        (error: unknown) => {
          if (!signal.aborted && launchSecrets.firstFailure(place))
            reportExecutionEngineError(runtime, error, 'launch_secrets');
          return error instanceof Error ? error.message : '';
        },
      ),
    ),
  );
  return reasons.find((reason) => reason !== undefined);
}

async function unreadLaunchSecretsReason(
  options: RunStepOptions,
  cwd: string,
  ledger: StepLedgerState,
): Promise<string | undefined> {
  ledger.launchSecretsUnreadReason ??= await readUnreadLaunchSecrets(
    options,
    cwd,
  );
  return ledger.launchSecretsUnreadReason;
}

async function launchSecretsRecovered(
  options: RunStepOptions,
  cwd: string,
  ledger: StepLedgerState,
  unread: keyof typeof LAUNCH_SECRETS_UNREAD_NOTES,
): Promise<boolean> {
  const reason = await unreadLaunchSecretsReason(options, cwd, ledger);
  if (reason === undefined) return true;
  ledger.launchSecretsUnread.add(unread);
  return false;
}

async function openStepLedgerAttempt(
  options: RunStepOptions,
  facts: {
    logMetadata: StepLogMetadata;
    inputValues: Record<string, string>;
    recoveryCheckpoint: AgentRecoveryCheckpoint | undefined;
    stepId: string;
    attempt: number;
    iteration: number;
    cwd: string;
  },
  ledger: StepLedgerState,
): Promise<PipelineLedgerAttempt | null> {
  const port = options.runtime.pipelineLedger;
  const { projectId, worktreeId } = options;
  const target = resolvePipelineLedgerTarget({
    projectId,
    worktreeId,
    executionContext: options.executionContext,
  });
  const model =
    facts.logMetadata.agent_model ??
    resolveExplicitAgentModel(facts.inputValues.model);
  const agent = resolvePipelineLedgerAgent({
    uses: options.step.uses,
    harness: facts.logMetadata.agent_harness,
    provider: facts.logMetadata.agent_provider,
    model,
    permissionPresetInput: facts.inputValues.permission_preset,
    hostRoute: port !== undefined,
    target,
  });
  if (agent.kind === 'excluded' || port === undefined || target === undefined) {
    return null;
  }
  if (agent.permissionPreset === 'dangerous_all')
    await launchSecretsRecovered(options, facts.cwd, ledger, 'review_withheld');
  const checkpoint = facts.recoveryCheckpoint;
  const identity = pipelineLedgerAttemptIdentity({
    resumedAgentSessionId:
      checkpoint === undefined ? undefined : options.ledgerAgentSessionId,
    checkpoint,
    predecessorAgentSessionId:
      checkpoint === undefined
        ? options.ledgerPredecessorAgentSessionId
        : undefined,
  });
  const thinkingEffort = facts.inputValues.thinking_effort?.trim();
  const attempt = await openPipelineLedgerAttempt(
    port,
    {
      executionId: options.executionId,
      ...(options.pipelineId ? { pipelineId: options.pipelineId } : {}),
      ...(options.pipelineName ? { pipelineName: options.pipelineName } : {}),
      target,
      ...(projectId ? { projectId } : {}),
      ...(worktreeId ? { worktreeId } : {}),
      physicalJobId: options.childId
        ? `${options.jobId}:${options.childId}`
        : options.jobId,
      logicalJobId: options.logicalJobId ?? options.jobId,
      jobName: options.jobName ?? options.jobId,
      stepId: facts.stepId,
      stepName: options.step.name ?? facts.stepId,
      attempt: facts.attempt + 1,
      iteration: facts.iteration,
      ...identity,
      harness: agent.harness,
      ...(model ? { model } : {}),
      ...(thinkingEffort ? { thinkingEffort } : {}),
      permissionPreset: agent.permissionPreset,
      secretValues: getSecretValues(options.secretEnv),
      launchSecrets: options.launchSecrets,
    },
    (error) => {
      ledger.failureCode = reportExecutionEngineError(
        options.runtime,
        error,
        'ledger_attempt',
      );
      return Promise.resolve();
    },
  );
  if (attempt === null) return null;
  if (!options.parentStepId) {
    await options
      .onRunningStepPatch?.(facts.stepId, {
        ledger_agent_session_id: attempt.agentSessionId,
      })
      .catch((): void => undefined);
  }
  return attempt;
}

async function openLedgerSubprocessTools(
  attempt: PipelineLedgerAttempt | null,
  cwd: string,
): Promise<
  | (PipelineLedgerSubprocessTools & { readonly instructions: string })
  | undefined
> {
  if (attempt === null) return undefined;
  try {
    const tools = await attempt.openSubprocessTools(cwd);
    return { ...tools, instructions: attempt.instructions };
  } catch {
    return undefined;
  }
}

async function openDisplacedAgentActionTools(
  options: RunStepOptions,
  launch: DisplacedClaudeStepLaunch | undefined,
  cwd: string,
  ledger: StepLedgerState,
): Promise<DisplacedClaudeAgentActionRoute | undefined> {
  if (launch?.openAgentActionTools === undefined) return undefined;
  if (!(await launchSecretsRecovered(options, cwd, ledger, 'review_withheld')))
    return undefined;
  try {
    return await launch.openAgentActionTools(cwd, () =>
      runSecretValues(options),
    );
  } catch {
    return undefined;
  }
}

async function botModeStepRefusal(
  options: RunStepOptions,
  step: WorkerPipelineBotModeStep,
  startedAt: string,
): Promise<StepResult | null> {
  const port = options.runtime.pipelineBotModeSteps;
  if (port === undefined) return null;
  const parsed = parseBotModeOrigins(options.botModeOrigins);
  if (parsed.kind === 'none') return null;
  if (parsed.kind === 'set' && parsed.origins.length === 0) return null;
  const admission = await port
    .admit(
      {
        executionId: options.executionId,
        jobId: options.jobId,
        stepId: options.parentStepId ?? options.step.id,
        step,
        origins: parsed.kind === 'set' ? parsed.origins : 'floor',
        ...(options.executionContext !== undefined && {
          executionContext: options.executionContext,
        }),
      },
      options.signal,
    )
    .catch((): PipelineBotModeStepAdmission => ({
      allowed: false,
      message:
        "This work's Bot mode couldn't be checked, so the step didn't run.",
    }));
  if (admission.allowed) return null;
  const cancelled = options.signal.aborted;
  return createStepResult({
    status: cancelled ? 'cancelled' : 'failure',
    conclusion: cancelled ? 'cancelled' : 'failure',
    outcome: cancelled ? 'cancelled' : 'failure',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    ...(!cancelled && { error: admission.message }),
    ...(!cancelled &&
      admission.block !== undefined && { bot_mode_block: admission.block }),
  });
}

function stepAdmissionRefusal(
  options: RunStepOptions,
  action: ResolvedActionRuntime | null,
  startedAt: string,
  logFile: string,
): StepResult | null {
  const error = options.runtime.admitStep?.({
    executionId: options.executionId,
    step: options.step,
    action,
    nested: options.parentStepId !== undefined,
    ...(options.pipelinePackageOverlay && {
      packageOverlay: options.pipelinePackageOverlay,
    }),
  });
  if (error === undefined || error === null) return null;
  return createStepResult({
    status: 'failure',
    conclusion: 'failure',
    outcome: 'failure',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    error,
    log_file: logFile,
  });
}

async function cancelledBeforeCapacity(
  { capacitySlot }: RunStepOptions,
  startedAt: string,
  logFile: string,
): Promise<StepResult | null> {
  if (!capacitySlot || (await capacitySlot.retake())) return null;
  return createStepResult({
    status: 'cancelled',
    conclusion: 'cancelled',
    outcome: 'cancelled',
    started_at: startedAt,
    completed_at: new Date().toISOString(),
    log_file: logFile,
  });
}

async function runStepBody(
  options: RunStepOptions,
  ledger: StepLedgerState,
): Promise<StepResult> {
  const currentDepth = options.depth ?? 0;
  if (currentDepth >= MAX_NESTED_STEP_DEPTH) {
    return createStepResult({
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      error: `Nested workflow or composite action depth exceeds maximum depth of ${MAX_NESTED_STEP_DEPTH}`,
    });
  }

  const startedAt = new Date().toISOString();
  let effectiveCwd: string;
  try {
    effectiveCwd = resolveStepCwd(options.cwd, options.step.working_directory);
  } catch (error) {
    return createStepResult({
      status: 'failure',
      conclusion: 'failure',
      outcome: 'failure',
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const stepId = options.parentStepId ?? options.step.id;
  const recoveryCheckpoint = recoveryCheckpointForStep(options);
  const attempt = options.attempt ?? 0;
  const iteration = options.iteration ?? 1;
  const recovery = options.recovery ?? 0;
  let spawnedLogPositions: StepLogPositionCursor | undefined;
  const onOutput = options.onStepOutput
    ? (stream: StepOutputEvent['stream'], data: string): void => {
        const logPosition = spawnedLogPositions?.claim(data);
        options.onStepOutput?.({
          executionId: options.executionId,
          jobId: options.jobId,
          jobName: options.jobName ?? options.jobId,
          stepId,
          stepName: options.step.name ?? stepId,
          attempt,
          iteration,
          recovery: recovery || undefined,
          stream,
          data,
          ...(logPosition ? { logPosition } : {}),
        });
      }
    : undefined;
  const [{ tempDir, outputFile, envFile }, logFile] = await Promise.all([
    createProcessFiles(
      options.runtime,
      options.executionId,
      options.jobId,
      stepId,
    ),
    ensureLogFile(
      options.runtime,
      options.executionId,
      options.jobId,
      actionLogStepId(options.actionPath ?? stepId),
      attempt,
      iteration,
      recovery,
      options.childId,
    ),
  ]);
  let logMetadata: StepLogMetadata = {};

  try {
    if (options.step.run) {
      const refused = await botModeStepRefusal(
        options,
        { kind: 'run' },
        startedAt,
      );
      if (refused) return refused;
      const notAdmitted = stepAdmissionRefusal(
        options,
        null,
        startedAt,
        logFile,
      );
      if (notAdmitted) return notAdmitted;
      const unadmitted = await cancelledBeforeCapacity(
        options,
        startedAt,
        logFile,
      );
      if (unadmitted) return unadmitted;
      await launchSecretsRecovered(
        options,
        effectiveCwd,
        ledger,
        'log_unmasked',
      );
      const processSpec = await buildRunProcessSpec(
        options.step,
        tempDir,
        options.runtime,
      );
      if (onOutput) {
        spawnedLogPositions = await openAppendingStepLogCursor(logFile);
      }
      options.onProcessStart?.();
      const result = await runSpawnedProcess(processSpec, {
        cwd: effectiveCwd,
        env: {
          ...buildSafeProcessEnv(options.runtime.processEnvironment),
          ...options.secretEnv,
          ...options.env,
          ...buildStepManagedEnv({
            OUTPUT: outputFile,
            ENV: envFile,
            LOG_FILE: logFile,
          }),
          ...buildBundledBinaryEnv(),
          ...buildExecutionMetadataEnv(options),
          ...getRtkManagedEnv(),
        },
        runtime: options.runtime,
        signal: options.signal,
        timeout_minutes: options.step.timeout_minutes,
        logFile,
        outputFile,
        envFile,
        secretValues: runSecretValues(options),
        onOutput,
        resource: {
          executionId: options.executionId,
          pipelineId: options.pipelineId,
          pipelineName: options.pipelineName,
          jobId: options.jobId,
          stepId,
          attempt,
          iteration,
          childId: options.childId,
          label: `${options.jobId} / ${stepId}`,
        },
      });

      const postProcessedResult = await postProcessSpawnedResult(
        result,
        options,
      );

      return createStepResult({
        ...postProcessedResult,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        resolved_run: options.step.run,
      });
    }

    const action = resolveActionRuntime(
      options.step.uses ?? '',
      options.runtime,
      options.repoPath,
      options.pipelinePackageOverlay,
    );
    if (!action) {
      logMetadata = resolveStepLogMetadata(options.step, action ?? undefined);
      if (
        options.onLogMetadataResolved &&
        Object.keys(logMetadata).length > 0
      ) {
        await options.onLogMetadataResolved(logMetadata);
      }
      return createStepResult({
        ...logMetadata,
        status: options.step.skip_on_missing_action ? 'skipped' : 'failure',
        conclusion: options.step.skip_on_missing_action ? 'skipped' : 'failure',
        outcome: options.step.skip_on_missing_action ? 'skipped' : 'failure',
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        error: options.step.skip_on_missing_action
          ? undefined
          : `Unable to resolve action "${options.step.uses}"`,
        log_file: logFile,
      });
    }

    const refused = await botModeStepRefusal(
      options,
      botModeStepOfAction(action, options.runtime),
      startedAt,
    );
    if (refused) return { ...refused, log_file: logFile };
    const notAdmitted = stepAdmissionRefusal(
      options,
      action,
      startedAt,
      logFile,
    );
    if (notAdmitted) return notAdmitted;

    const rawInputValues = resolveActionInputs(action, options.step);
    if (recoveryCheckpoint === undefined && resumesAgentSession(action)) {
      const foreign = await pairedSessionRefusal(
        options,
        rawInputValues.session_id?.trim() ?? '',
      );
      if (foreign !== null) throw new Error(foreign);
    }
    let resolvedAgentInputs = await resolvePipelineModelInputs({
      step: options.step,
      inputValues: rawInputValues,
      modelAliases: options.modelAliases,
      modelAliasPreferences: options.modelAliasPreferences,
      runtime: options.runtime,
      scope: {
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
        ...(options.executionContext !== undefined && {
          executionContext: options.executionContext,
        }),
      },
    });
    const policyProbes = await collectModelPolicyProbes({
      action,
      uses: options.step.uses,
      rawInputValues,
      resolved: resolvedAgentInputs,
      env: options.env,
      modelAliases: options.modelAliases,
      modelAliasPreferences: options.modelAliasPreferences,
      runtime: options.runtime,
      scope: {
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
        ...(options.executionContext
          ? { executionContext: options.executionContext }
          : {}),
      },
    });
    for (const probe of policyProbes) {
      if (
        !(await options.runtime.isModelBlockedByOrgPolicy(probe.probeModel, {
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
          ...(options.executionContext
            ? { executionContext: options.executionContext }
            : {}),
        }))
      ) {
        continue;
      }
      options.runtime.recordModelPolicyRefusal?.({
        executionId: options.executionId,
        jobId: options.jobId,
        stepId: options.step.id,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
        modelId: probe.probeModel,
      });
      throw new Error(
        probe.source === 'step'
          ? `Model "${probe.displayModel}" is blocked by your organization policy.`
          : probe.source === 'action-default'
            ? `Step "${options.step.id}" does not specify "${probe.input}", and your organization has not approved "${probe.displayModel}", the model action "${options.step.uses}" falls back to. Set an explicit "${probe.input}" input for this step.`
            : `Step "${options.step.id}" does not specify a model, and your organization has not approved the default model "${DEFAULT_CLAUDE_MODEL}". Set an explicit "${probe.input}" input for this step.`,
      );
    }
    if (options.runtime.checkNativeModelGatewayRoute) {
      for (const probe of policyProbes) {
        const harness =
          probe.input === 'model' && recoveryCheckpoint?.harness
            ? recoveryCheckpoint.harness
            : getExecutionHarnessForModel(probe.probeModel);
        const unrouted =
          isNativeOnlyHarness(harness) ||
          (harness === 'codex' &&
            getModelSource(probe.probeModel) === 'ollama');
        if (!unrouted) continue;
        const route = await options.runtime.checkNativeModelGatewayRoute(
          probe.probeModel,
          {
            ...(options.projectId ? { projectId: options.projectId } : {}),
            ...(options.worktreeId ? { worktreeId: options.worktreeId } : {}),
            ...(options.executionContext
              ? { executionContext: options.executionContext }
              : {}),
          },
        );
        if (!route.ok) throw new Error(route.message);
      }
    }
    const pinnedModelInputs: Record<string, string> = {};
    for (const probe of policyProbes) {
      if (probe.pin) {
        pinnedModelInputs[probe.input] = probe.probeModel;
      }
    }
    if (Object.keys(pinnedModelInputs).length > 0) {
      resolvedAgentInputs = {
        ...resolvedAgentInputs,
        inputValues: {
          ...resolvedAgentInputs.inputValues,
          ...pinnedModelInputs,
        },
      };
    }
    logMetadata = resolveStepLogMetadata(
      options.step,
      action,
      resolvedAgentInputs.inputValues,
      resolvedAgentInputs.selectedModel,
      resolvedAgentInputs.aliasName,
      resolvedAgentInputs.aliasPluginCollectionIds,
    );
    if (resolvedAgentInputs.agentId) {
      logMetadata.agent_model_config = {
        ...mergeAgentModelConfig(
          options.modelConfig,
          logMetadata.agent_model_config ?? {},
        ),
        agentId: resolvedAgentInputs.agentId,
        baseModel: resolvedAgentInputs.runtimeModel,
      };
    }
    if (recoveryCheckpoint?.harness && logMetadata.agent_model) {
      logMetadata.agent_harness = isNativeOnlyHarness(
        recoveryCheckpoint.harness,
      )
        ? recoveryCheckpoint.harness
        : requireHeadlessHarness(recoveryCheckpoint.harness);
    }

    if (options.onLogMetadataResolved && Object.keys(logMetadata).length > 0) {
      await options.onLogMetadataResolved(logMetadata);
    }

    const effectiveScope =
      options.scope ??
      inferExecutionScope({
        projectId: options.projectId,
        worktreeId: options.worktreeId,
      });
    if (!executionContextSatisfies(action.definition.scopes, effectiveScope)) {
      throw new Error(
        `Step "${options.step.id}" in job "${options.jobId}" uses action "${options.step.uses}" which does not support execution scope "${effectiveScope}"`,
      );
    }

    const runsUsing = effectiveRunsUsing(action, options.runtime);

    if (options.step.target && runsUsing !== 'pipeline') {
      throw new Error(
        `Step "${options.step.id}" in job "${options.jobId}" defines target but action "${options.step.uses}" is not a workflow action`,
      );
    }

    if (
      options.step.uses !== undefined &&
      REVIEW_POSTING_ACTIONS.has(options.step.uses)
    ) {
      const reason = await unreadLaunchSecretsReason(
        options,
        effectiveCwd,
        ledger,
      );
      if (reason !== undefined)
        throw new Error(
          `This review wasn't posted. An earlier agent step may have quoted a secret in it, and ${BRAND.displayName} couldn't read that step's secrets to hide them. Open the app and retry, or run the workflow again. ${reason}`.trim(),
        );
    } else {
      await launchSecretsRecovered(
        options,
        effectiveCwd,
        ledger,
        options.step.uses !== undefined &&
          GITHUB_TEXT_ACTIONS.has(options.step.uses)
          ? 'text_unmasked'
          : 'log_unmasked',
      );
    }

    if (runsUsing === 'composite') {
      return await runCompositeAction(action, {
        ...options,
        resolvedCwd: effectiveCwd,
        logFile,
        outputFile,
        envFile,
        logMetadata,
      });
    }

    if (runsUsing === 'pipeline') {
      return await runNestedPipelineAction(action, {
        ...options,
        resolvedCwd: effectiveCwd,
        logFile,
        logMetadata,
      });
    }

    if (runsUsing === 'host') {
      return await runHostAction(action, {
        step: options.step,
        runtime: options.runtime,
        signal: options.signal,
        executionId: options.executionId,
        jobId: options.jobId,
        stepId,
        resolveStepId: () =>
          hostStepIdOf({
            actionPath: options.actionPath ?? stepId,
            earlierSteps: options.earlierSteps,
            logFileOf: (id) =>
              getStepLogFilePath(
                options.runtime,
                options.executionId,
                options.jobId,
                id,
                attempt,
                iteration,
                0,
                options.childId,
              ),
          }),
        keepEarlierSteps: options.keepEarlierSteps,
        attempt,
        iteration,
        childId: options.childId,
        pipelineId: options.pipelineId,
        pipelineName: options.pipelineName,
        executionContext: options.executionContext,
        initiationSource: options.initiationSource,
        agentOrigin: options.agentOrigin,
        botModeOrigins: options.botModeOrigins,
        initiator: options.initiator,
        cwd: effectiveCwd,
        secretValues: runSecretValues(options),
        resolveModel: async (value) => {
          const route = resolveHostStepModel({
            value,
            modelAliases: options.modelAliases,
            modelAliasPreferences: options.modelAliasPreferences,
          });
          const alias = options.modelAliases?.find(
            (candidate) => candidate.id === value,
          );
          const defaults = alias
            ? (preferenceToDefaults(
                options.modelAliasPreferences?.[alias.id],
              ) ?? alias.defaults)
            : undefined;
          if (alias && defaults && 'agent_id' in defaults) {
            const parsed = parseAgentRouteModelId(route);
            logMetadata.model_alias = alias.id;
            logMetadata.model_alias_name = alias.name;
            const parsedSend = parseSendAgentMessageInputs(rawInputValues);
            const settings = parsedSend.ok ? parsedSend.value.settings : {};
            logMetadata.agent_model_config = {
              ...mergeAgentModelConfig(options.modelConfig, {
                ...logMetadata.agent_model_config,
                ...(settings.thinkingEffort !== undefined
                  ? { thinkingLevel: settings.thinkingEffort }
                  : {}),
                ...(settings.fastMode !== undefined
                  ? { fastMode: settings.fastMode }
                  : {}),
                ...(settings.speed !== undefined
                  ? { speed: settings.speed }
                  : {}),
              }),
              agentId: parsed?.agentId ?? route,
              requestedModel: route,
              ...(parsed ? { baseModel: parsed.baseModel } : {}),
            };
            await options.onLogMetadataResolved?.(logMetadata);
          }
          return route;
        },
        pluginCollectionSelections: (id) => {
          const snapshot = options.resolvedPluginCollections?.[id];
          return snapshot?.chatSelections ?? snapshot?.selections;
        },
        inputValues: rawInputValues,
        logFile,
        logMetadata,
      });
    }

    const refusedStep = (error: string): StepResult =>
      createStepResult({
        status: 'failure',
        conclusion: 'failure',
        outcome: 'failure',
        ...logMetadata,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        error,
        log_file: logFile,
      });
    const isAgentStep =
      action.definition.log_format_hint === 'agent' ||
      options.step.log_format_hint === 'agent' ||
      MODEL_AWARE_AGENT_ACTIONS.has(options.step.uses ?? '') ||
      DIRECT_CLAUDE_PROVIDER_ACTIONS.has(options.step.uses ?? '');
    if (
      isAgentStep &&
      options.runtime.withoutApp &&
      !options.runtime.openAgentStep
    )
      return refusedStep(AGENT_STEP_WITHOUT_APPROVALS);

    const unadmitted = await cancelledBeforeCapacity(
      options,
      startedAt,
      logFile,
    );
    if (unadmitted) return unadmitted;

    const ollamaEnv = await resolveActionOllamaEnv(
      options.step,
      action,
      options.runtime,
      resolvedAgentInputs.inputValues,
      recoveryCheckpoint?.harness,
    );
    const settingSources =
      parseSettingSources(resolvedAgentInputs.inputValues.setting_sources) ??
      DEFAULT_AGENT_SETTING_SOURCES;
    const usesTerminalWorker =
      options.agentTerminalMode &&
      options.runtime.agentPromptWorker &&
      (options.step.uses === 'builtin/agent-prompt' ||
        (options.step.uses === 'builtin/agent-resume' &&
          resolvedAgentInputs.inputValues.session_id?.trim()));
    if (
      resolvedAgentInputs.agentModelOverride &&
      !usesTerminalWorker &&
      (recoveryCheckpoint?.harness ??
        getExecutionHarnessForModel(resolvedAgentInputs.runtimeModel ?? '')) ===
        'claude' &&
      Object.values(
        resolvedAgentInputs.syntheticSelectionsByCollectionId ?? {},
      ).some((selections) => (selections.mcpServerRefs?.length ?? 0) > 0)
    ) {
      throw new Error(
        "This workflow cannot load the Agent's selected MCP servers. Choose another model or run it with a terminal worker.",
      );
    }
    const displacedWorkerCandidate =
      options.claudeWorkerStrictMcp === true &&
      !usesTerminalWorker &&
      (options.step.uses === 'builtin/agent-prompt' ||
        options.step.uses === 'builtin/agent-resume') &&
      (recoveryCheckpoint?.harness ??
        (resolvedAgentInputs.runtimeModel
          ? getExecutionHarnessForModel(resolvedAgentInputs.runtimeModel)
          : 'claude')) === 'claude';
    const workerModel = resolveExplicitAgentModel(
      resolvedAgentInputs.inputValues.model,
    );
    const runsOnTerminalWorker = usesTerminalWorker
      ? !workerModel ||
        (recoveryCheckpoint?.harness ??
          getExecutionHarnessForModel(workerModel)) === 'claude'
      : false;
    const materializeStepPlugins = (
      launch: DisplacedClaudeLaunchEnv | undefined,
    ): ReturnType<typeof materializePluginCollectionRuntime> =>
      materializePluginCollectionRuntime({
        ...options,
        effectiveCwd,
        settingSources,
        logFile,
        agentProvider: displacedWorkerCandidate
          ? 'claude'
          : logMetadata.agent_provider,
        pluginCollectionIds: [
          ...resolveStepPluginCollectionIds(options.step),
          ...resolvedAgentInputs.aliasPluginCollectionIds,
        ],
        syntheticSelectionsByCollectionId:
          resolvedAgentInputs.syntheticSelectionsByCollectionId,
        terminalWorker: runsOnTerminalWorker,
        ...(launch
          ? {
              hostClaudeConfig: {
                ...(launch.claudeConfigDir !== undefined
                  ? { configDir: launch.claudeConfigDir }
                  : {}),
                ...(launch.home !== undefined ? { home: launch.home } : {}),
                ...(launch.admissionSessionId !== undefined
                  ? { sessionId: launch.admissionSessionId }
                  : {}),
              },
            }
          : {}),
      });
    let pluginCollectionRuntime = await materializeStepPlugins(undefined);
    let displacedWorkerStep: DisplacedClaudeStepLaunch | undefined;
    if (
      displacedWorkerCandidate &&
      !pluginCollectionRuntime.hasLocalClaudePlugins
    ) {
      const displacedSite =
        options.step.uses === 'builtin/agent-resume'
          ? 'agent_resume'
          : 'workflow_step';
      const admitDisplaced = options.runtime.admitDisplacedClaudeLaunch;
      if (!admitDisplaced) {
        throw new DisplacedClaudeLaunchRefusedError(
          'host_gate_unavailable',
          displacedSite,
        );
      }
      const preset = parsePermissionPreset(
        resolvedAgentInputs.inputValues.permission_preset,
      );
      const resumeSessionId =
        displacedSite === 'agent_resume'
          ? resolvedAgentInputs.inputValues.session_id?.trim()
          : undefined;
      if (displacedSite === 'agent_resume') {
        const inputs = resolvedAgentInputs.inputValues;
        const aliases = Object.keys(inputs).filter(
          (name) => inputsToEnv({ [name]: '' }).INPUT_SESSION_ID !== undefined,
        );
        const conflictingEnv = [options.env, options.secretEnv].some((layer) =>
          Object.entries(layer ?? {}).some(
            ([key, value]) =>
              key.toUpperCase() === 'INPUT_SESSION_ID' &&
              value.trim() !== resumeSessionId,
          ),
        );
        if (
          !resumeSessionId ||
          conflictingEnv ||
          aliases.length !== 1 ||
          inputsToEnv(inputs).INPUT_SESSION_ID?.trim() !== resumeSessionId
        ) {
          throw new DisplacedClaudeLaunchRefusedError(
            'session_id_ambiguous',
            displacedSite,
          );
        }
      }
      displacedWorkerStep = await admitDisplaced({
        site: displacedSite,
        ...(options.projectId !== undefined
          ? { projectId: options.projectId }
          : {}),
        ...(options.worktreeId !== undefined
          ? { worktreeId: options.worktreeId }
          : {}),
        cwd: effectiveCwd,
        fullAccess: preset === 'dangerous_all',
        planMode: preset === 'plan',
        inProcessToolGuard: false,
        trustedEnvOverride: ollamaEnv,
        ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
        executionId: options.executionId,
      });
      if (
        resumeSessionId &&
        !options.runtime.resolveClaudeModAdmissionContext
      ) {
        throw new DisplacedClaudeLaunchRefusedError(
          'host_gate_unavailable',
          displacedSite,
        );
      }
      if (
        resumeSessionId &&
        displacedWorkerStep.admissionSessionId !== resumeSessionId
      ) {
        throw new DisplacedClaudeLaunchRefusedError(
          'session_id_ambiguous',
          displacedSite,
        );
      }
      if (options.runtime.resolveClaudeModAdmissionContext) {
        pluginCollectionRuntime =
          await materializeStepPlugins(displacedWorkerStep);
        if (pluginCollectionRuntime.hasLocalClaudePlugins) {
          throw new DisplacedClaudeLaunchRefusedError(
            'claude_config_unresolved',
            displacedSite,
          );
        }
      }
    }
    if (
      displacedWorkerStep &&
      (Object.keys(pluginCollectionRuntime.mcpServers).length > 0 ||
        pluginCollectionRuntime.unfilledMcpServers)
    ) {
      throw new Error(
        "This step's plugin collection needs MCP servers that only a Claude terminal worker loads, and Claude terminal workers are off on this build.",
      );
    }
    const selectedAgentModel = resolveExplicitAgentModel(
      resolvedAgentInputs.inputValues.model,
    );
    if (
      selectedAgentModel &&
      isGatewayOnlyModel(selectedAgentModel) &&
      !options.runtime.resolveAiCreditsRouting &&
      !(
        (recoveryCheckpoint?.harness ??
          getExecutionHarnessForModel(selectedAgentModel)) === 'opencode' &&
        options.runtime.opencodePromptRunner
      )
    ) {
      throw new Error(
        `Model "${selectedAgentModel}" requires AI Credits, but this runtime cannot route AI Credits requests.`,
      );
    }
    ledger.attempt = await openStepLedgerAttempt(
      options,
      {
        logMetadata,
        inputValues: resolvedAgentInputs.inputValues,
        recoveryCheckpoint,
        stepId,
        attempt,
        iteration,
        cwd: effectiveCwd,
      },
      ledger,
    );
    const codexResult = await maybeRunCodexPrompt({
      runStepOptions: { ...options, recoveryCheckpoint },
      inputValues: resolvedAgentInputs.inputValues,
      pluginCollectionRuntime,
      effectiveCwd,
      tempDir,
      logFile,
      startedAt,
      stepId,
      attempt,
      iteration,
      logMetadata,
      ledgerAttempt: ledger.attempt,
    });
    if (codexResult) {
      return codexResult;
    }
    const cursorResult = await maybeRunAccountProviderPrompt({
      runStepOptions: { ...options, recoveryCheckpoint },
      ledgerAttempt: ledger.attempt,
      inputValues: resolvedAgentInputs.inputValues,
      pluginCollectionRuntime,
      effectiveCwd,
      tempDir,
      logFile,
      startedAt,
      stepId,
      attempt,
      iteration,
      logMetadata,
    });
    if (cursorResult) {
      return cursorResult;
    }
    const hostHelperTurn = await maybeRunHostHelperModelTurn({
      runStepOptions: { ...options, recoveryCheckpoint },
      ledgerAttempt: ledger.attempt,
      inputValues: resolvedAgentInputs.inputValues,
      pluginCollectionRuntime,
      effectiveCwd,
      tempDir,
      logFile,
      startedAt,
      stepId,
      attempt,
      iteration,
      logMetadata,
    });
    if (hostHelperTurn?.kind === 'done') {
      return hostHelperTurn.result;
    }
    const hostHelperBatch = hostHelperTurn
      ? null
      : resolveHostHelperBatch(options.step.uses, policyProbes);
    const aiCreditsRoutingContext = buildStepAiCreditsRoutingContext(options);
    let aiCredits: Awaited<ReturnType<typeof resolveActionAiCreditsEnv>>;
    try {
      aiCredits = hostHelperTurn
        ? hostHelperTurn.aiCredits
        : hostHelperBatch
          ? hostHelperNoAiCredits()
          : await resolveActionAiCreditsEnv(
              options.step,
              action,
              options.runtime,
              resolvedAgentInputs.inputValues,
              aiCreditsRoutingContext,
              isNativeOnlyHarness(recoveryCheckpoint?.harness)
                ? undefined
                : requireHeadlessHarness(recoveryCheckpoint?.harness),
              policyProbes[0],
            );
    } catch (error) {
      if (aiCreditsRoutingContext.routeSessionId) {
        await options.runtime.releaseAiCreditsRouting?.(
          aiCreditsRoutingContext.routeSessionId,
        );
      }
      throw error;
    }
    const ownsRoute =
      !hostHelperTurn &&
      !hostHelperBatch &&
      (aiCredits.routed || aiCredits.accountProxyRouted);
    const workerRouteSessionId = ownsRoute
      ? aiCreditsRoutingContext.routeSessionId
      : undefined;
    let workerResult: StepResult | null;
    try {
      workerResult = await maybeRunAgentPromptWorker({
        action,
        accountProxyRouted: aiCredits.accountProxyRouted,
        accountProxyConnectionId: aiCredits.accountProxyConnectionId,
        runStepOptions: { ...options, recoveryCheckpoint },
        inputValues:
          aiCredits.model &&
          options.step.uses &&
          MODEL_AWARE_AGENT_ACTIONS.has(options.step.uses)
            ? { ...resolvedAgentInputs.inputValues, model: aiCredits.model }
            : resolvedAgentInputs.inputValues,
        pluginCollectionRuntime,
        effectiveCwd,
        tempDir,
        logFile,
        startedAt,
        stepId,
        attempt,
        iteration,
        logMetadata,
        claudeEnvOverride: { ...ollamaEnv, ...aiCredits.env },
        aiCreditsRouteSessionId: aiCreditsRoutingContext.routeSessionId,
        secretValues: [...runSecretValues(options), ...aiCredits.secretValues],
        ledgerAttempt: ledger.attempt,
      });
    } catch (error) {
      if (workerRouteSessionId) {
        await options.runtime.releaseAiCreditsRouting?.(workerRouteSessionId);
      }
      throw error;
    }
    if (workerResult) {
      if (workerRouteSessionId) {
        await options.runtime.releaseAiCreditsRouting?.(workerRouteSessionId);
      }
      return aiCredits.routed
        ? {
            ...workerResult,
            outputs: {
              ...workerResult.outputs,
              [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true',
              ...(aiCredits.modelGatewayRouted
                ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
                : {}),
            },
          }
        : aiCredits.accountProxyRouted
          ? {
              ...workerResult,
              outputs: {
                ...workerResult.outputs,
                ...accountProxyRouteOutputs(
                  aiCreditsRoutingContext.routeSessionId,
                ),
              },
            }
          : workerResult;
    }
    const fallbackRouteSessionId = ownsRoute
      ? aiCreditsRoutingContext.routeSessionId
      : undefined;
    let displacedActionRoute: DisplacedClaudeAgentActionRoute | undefined;
    let agentStep: Extract<PipelineAgentStep, { kind: 'opened' }> | undefined;
    try {
      if (options.runtime.openAgentStep && isAgentStep) {
        const opened = await options.runtime.openAgentStep({
          executionId: options.executionId,
          jobId: options.jobId,
          stepId,
          attempt,
          iteration,
          model: resolvedAgentInputs.inputValues.model?.trim() || 'none',
          cwd: effectiveCwd,
          planMode:
            resolvedAgentInputs.inputValues.permission_preset?.trim() ===
            'plan',
          structuredOutput: answersInSchema(
            options.step.uses,
            resolvedAgentInputs.inputValues,
          ),
          signal: options.signal,
        });
        if (opened.kind === 'refused') return refusedStep(opened.reason);
        agentStep = opened;
      }
      const launchSecrets = displacedWorkerStep
        ? await readLaunchSecretValues(displacedWorkerStep)
        : { env: {}, values: [] };
      if (displacedWorkerStep)
        await options.launchSecrets.add(
          {
            ...(displacedWorkerStep.projectId !== undefined
              ? { project_id: displacedWorkerStep.projectId }
              : {}),
            ...(options.worktreeId !== undefined
              ? { worktree_id: options.worktreeId }
              : {}),
          },
          launchSecrets.values,
        );
      const ledgerRoute = await openLedgerSubprocessTools(
        ledger.attempt,
        effectiveCwd,
      );
      displacedActionRoute =
        ledgerRoute === undefined
          ? await openDisplacedAgentActionTools(
              options,
              displacedWorkerStep,
              effectiveCwd,
              ledger,
            )
          : undefined;
      const ledgerSubprocess =
        ledgerRoute ??
        (displacedActionRoute
          ? {
              mcpServers: displacedActionRoute.mcpServers,
              allowedTools: displacedActionRoute.allowedTools,
              secretValues: displacedActionRoute.secretValues,
              instructions: '',
            }
          : undefined);
      const stepSecretValues = [
        ...getSecretValues(options.secretEnv),
        ...aiCredits.secretValues,
        ...(ledgerSubprocess?.secretValues ?? []),
        ...launchSecrets.values,
      ];
      const agentSecretValuesEnv = (): Record<string, string> =>
        buildBrandManagedEnv({
          AGENT_SECRET_VALUES: JSON.stringify([
            ...stepSecretValues,
            ...options.launchSecrets.values,
          ]),
        });
      const processEnv = buildSafeProcessEnv(
        options.runtime.processEnvironment,
      );
      const bundledEnv = buildBundledBinaryEnv();
      const actionInputs = displacedWorkerStep
        ? displacedAgentInputs(resolvedAgentInputs.inputValues)
        : resolvedAgentInputs.inputValues;
      const runtimeEnv = {
        ...(displacedWorkerStep
          ? displacedActionEnv(displacedWorkerStep, processEnv)
          : {
              ...processEnv,
              ...ollamaEnv,
              ...options.secretEnv,
              ...options.env,
            }),
        ...inputsToEnv(
          aiCredits.model && aiCredits.modelInput
            ? { ...actionInputs, [aiCredits.modelInput]: aiCredits.model }
            : actionInputs,
        ),
        ...(logMetadata.agent_harness
          ? buildBrandManagedEnv({
              PIPELINE_AGENT_HARNESS: logMetadata.agent_harness,
            })
          : {}),
        ...buildModelAliasDiagnosticEnv(resolvedAgentInputs),
        ...(displacedWorkerStep ? {} : pluginCollectionRuntime.env),
        ...aiCredits.env,
        ...buildStepManagedEnv({
          OUTPUT: outputFile,
          ENV: envFile,
          LOG_FILE: logFile,
          ACTION_PATH: action.actionDir,
          PIPELINE_AGENT_RECOVERY: 'true',
        }),
        ...(options.step.uses &&
        (MODEL_AWARE_AGENT_ACTIONS.has(options.step.uses) ||
          DIRECT_CLAUDE_PROVIDER_ACTIONS.has(options.step.uses) ||
          options.step.uses === 'builtin/github-post-review-comment')
          ? agentSecretValuesEnv()
          : {}),
        ...bundledEnv,
        ...buildExecutionMetadataEnv(options),
        ...getRtkManagedEnv(),
      };
      for (const name of [
        ...brandEnvCandidates(HOST_HELPER_MODEL_RESULT_ENV),
        ...brandEnvCandidates(HOST_HELPER_PREPARE_ENV),
        ...brandEnvCandidates(HOST_HELPER_RESULTS_ENV),
      ]) {
        delete runtimeEnv[name];
      }
      if (hostHelperTurn?.kind === 'ready') {
        setBrandEnv(
          runtimeEnv,
          HOST_HELPER_MODEL_RESULT_ENV,
          hostHelperTurn.resultFile,
        );
      }
      deleteEnvNamesAnyCase(
        runtimeEnv,
        brandEnvCandidates('PIPELINE_LEDGER_TOOLS'),
      );
      if (ledgerSubprocess) {
        setBrandEnv(
          runtimeEnv,
          'PIPELINE_LEDGER_TOOLS',
          JSON.stringify({
            mcpServers: ledgerSubprocess.mcpServers,
            allowedTools: ledgerSubprocess.allowedTools,
            instructions: ledgerSubprocess.instructions,
          }),
        );
      }
      deleteEnvNamesAnyCase(runtimeEnv, brandEnvCandidates(TOOL_APPROVALS_ENV));
      if (agentStep) {
        setBrandEnv(
          runtimeEnv,
          TOOL_APPROVALS_ENV,
          JSON.stringify(agentStep.approvals),
        );
      }
      deleteEnvNamesAnyCase(
        runtimeEnv,
        brandEnvCandidates('PIPELINE_CLAUDE_STRICT_MCP'),
      );
      if (displacedWorkerStep) {
        setBrandEnv(runtimeEnv, 'PIPELINE_CLAUDE_STRICT_MCP', '1');
      }
      if (displacedWorkerStep) {
        applyDisplacedStepHostEnv(runtimeEnv, displacedWorkerStep, {
          secretEnv: launchSecrets.env,
        });
      }
      if (options.runtime.resolveClaudeModAdmissionContext) {
        for (const name of brandEnvCandidates('CLAUDE_MOD_ADMISSION')) {
          delete runtimeEnv[name];
        }
        if (pluginCollectionRuntime.claudeModAdmission) {
          if (
            !sameClaudeConfigDir(
              runtimeEnv,
              pluginCollectionRuntime.claudeModAdmissionConfigDir,
              effectiveCwd,
            )
          ) {
            throw new Error(
              'Claude Mod admission checked a different Claude config folder than this step uses.',
            );
          }
          if (pluginCollectionRuntime.checksClaudeMods)
            delete runtimeEnv.CLAUDE_CODE_PLUGIN_DIRS;
          setBrandEnv(
            runtimeEnv,
            'CLAUDE_MOD_ADMISSION',
            JSON.stringify(pluginCollectionRuntime.claudeModAdmission),
          );
        }
      }
      const steering =
        agentStep && findVariableThatSteersClaude(runtimeEnv, processEnv);
      if (steering !== undefined)
        return refusedStep(agentStepVariableRefusal(steering));
      let processSpec: ProcessSpec;
      if (runsUsing === 'node') {
        processSpec = getNodeProcessSpec(
          [action.mainPath ?? ''],
          ((await options.runtime.resolveNodeRuntime?.()) ?? options.runtime)
            .nodeProcess,
        );
      } else if (runsUsing === 'python') {
        processSpec = getPythonProcessSpec(action.mainPath ?? '');
      } else {
        const tsxProcessSpec = await getTsxCommand(options.runtime);
        processSpec = {
          ...tsxProcessSpec,
          args: [...tsxProcessSpec.args, action.mainPath ?? ''],
        };
      }

      let helperDeadlineAt =
        hostHelperTurn?.kind === 'ready'
          ? hostHelperTurn.deadlineAt
          : undefined;
      if (hostHelperBatch) {
        helperDeadlineAt = Date.now() + options.step.timeout_minutes * 60_000;
        const batch = await runHostHelperBatch({
          runStepOptions: { ...options, recoveryCheckpoint },
          inputValues: resolvedAgentInputs.inputValues,
          pluginCollectionRuntime,
          effectiveCwd,
          tempDir,
          logFile,
          startedAt,
          stepId,
          attempt,
          iteration,
          logMetadata,
          batch: hostHelperBatch,
          processSpec,
          runtimeEnv,
          secretValues: [...stepSecretValues, ...options.launchSecrets.values],
          deadlineAt: helperDeadlineAt,
        });
        if (batch.kind === 'done') return batch.result;
        aiCredits = batch.aiCredits;
        setBrandEnv(runtimeEnv, HOST_HELPER_RESULTS_ENV, batch.resultsFile);
        Object.assign(runtimeEnv, agentSecretValuesEnv());
      }

      if (onOutput) {
        spawnedLogPositions = await openAppendingStepLogCursor(logFile);
      }
      const stepTimeoutMs = options.step.timeout_minutes * 60_000;
      const helperRemainingMs =
        helperDeadlineAt !== undefined
          ? Math.min(stepTimeoutMs, helperDeadlineAt - Date.now())
          : undefined;
      const actionTimeoutMinutes =
        helperRemainingMs === undefined
          ? options.step.timeout_minutes
          : helperRemainingMs / 60_000;
      let result: CompletedProcessResult;
      if (helperRemainingMs !== undefined && helperRemainingMs <= 0) {
        const cancelled = options.signal.aborted;
        result = {
          status: cancelled ? 'cancelled' : 'failure',
          conclusion: cancelled ? 'cancelled' : 'failure',
          outcome: cancelled ? 'cancelled' : 'failure',
          ...(cancelled ? {} : { error: stepTimedOutMessage(stepTimeoutMs) }),
          outputs: {},
          dynamic_env: {},
          log_file: logFile,
        };
      } else {
        options.onProcessStart?.();
        const spawned = await runSpawnedProcess(processSpec, {
          cwd: effectiveCwd,
          env: runtimeEnv,
          runtime: options.runtime,
          signal: agentStep
            ? AbortSignal.any([options.signal, agentStep.stopped])
            : options.signal,
          timeout_minutes: actionTimeoutMinutes,
          agentTerminalResultGraceMs:
            logMetadata.log_format_hint === 'agent'
              ? getAgentTerminalResultGraceMs()
              : undefined,
          logFile,
          outputFile,
          envFile,
          secretValues: [...stepSecretValues, ...options.launchSecrets.values],
          onOutput,
          resource: {
            executionId: options.executionId,
            pipelineId: options.pipelineId,
            pipelineName: options.pipelineName,
            jobId: options.jobId,
            stepId,
            attempt,
            iteration,
            childId: options.childId,
            label: `${options.jobId} / ${stepId}`,
          },
        });
        result =
          helperRemainingMs !== undefined &&
          spawned.error === stepTimedOutMessage(actionTimeoutMinutes * 60_000)
            ? { ...spawned, error: stepTimedOutMessage(stepTimeoutMs) }
            : spawned;
      }
      const refusal = await agentStep?.close(options.signal.aborted);
      if (refusal !== undefined && refusal !== null && !options.signal.aborted)
        return refusedStep(refusal);

      const postProcessedResult = await postProcessSpawnedResult(
        result,
        options,
      );
      const agentRecoveryResult = await buildAgentRecoveryStepResult({
        result: postProcessedResult,
        shutdown: isShutdownSignal(options.signal),
        step: options.step,
        tempDir,
        executionDir: path.join(
          options.runtime.executionsDir,
          options.executionId,
        ),
        attempt,
        iteration,
        jobId: options.jobId,
        stepId,
        model: logMetadata.agent_model,
        childId: options.childId,
        priorAgentActivity:
          recoveryCheckpointForStep(options)?.had_agent_activity === true,
        accountProxyRouted: aiCredits.accountProxyRouted,
        accountProxyConnectionId: aiCredits.accountProxyConnectionId,
      });
      const publicOutputs = sanitizeAgentFailureOutputKeys(
        postProcessedResult.outputs,
      );

      return createStepResult({
        ...postProcessedResult,
        ...(agentRecoveryResult ?? {}),
        outputs: aiCredits.routed
          ? {
              ...(agentRecoveryResult?.outputs ?? publicOutputs),
              [AI_CREDITS_ROUTED_OUTPUT_KEY]: 'true',
              ...(aiCredits.modelGatewayRouted
                ? { [MODEL_GATEWAY_ROUTED_OUTPUT_KEY]: 'true' }
                : {}),
            }
          : aiCredits.accountProxyRouted
            ? {
                ...(agentRecoveryResult?.outputs ?? publicOutputs),
                ...accountProxyRouteOutputs(
                  aiCreditsRoutingContext.routeSessionId,
                ),
              }
            : (agentRecoveryResult?.outputs ?? publicOutputs),
        ...logMetadata,
        agent_account_type: agentStep?.accountType,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
      });
    } finally {
      await agentStep?.close(true);
      displacedActionRoute?.close();
      if (fallbackRouteSessionId) {
        await options.runtime.releaseAiCreditsRouting?.(fallbackRouteSessionId);
      }
    }
  } catch (error) {
    const code = executionFailureCode(error);
    const engineFailure =
      !options.signal.aborted &&
      !isRunStateSaveError(error) &&
      !(error instanceof DisplacedClaudeLaunchRefusedError) &&
      !(error instanceof PipelineCreditsRefusalError) &&
      code !== 'Error';
    if (engineFailure)
      reportExecutionEngineError(options.runtime, error, 'step_runner');
    const carried =
      !options.signal.aborted &&
      error instanceof HostHelperPrepareError &&
      isExecutionFailureOrigin(error.failureOrigin) &&
      (error.failureOrigin === 'spawn' ||
        error.failureOrigin === 'host_port') &&
      isExecutionFailureCode(error.failureCode)
        ? { origin: error.failureOrigin, code: error.failureCode }
        : undefined;
    return createStepResult({
      status: options.signal.aborted ? 'cancelled' : 'failure',
      conclusion: options.signal.aborted ? 'cancelled' : 'failure',
      outcome: options.signal.aborted ? 'cancelled' : 'failure',
      ...(engineFailure && {
        failure_origin: 'engine',
        failure_code: code,
      }),
      ...(carried && {
        failure_origin: carried.origin,
        failure_code: carried.code,
      }),
      ...logMetadata,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      error: String(error),
      log_file: logFile,
      ...(!options.signal.aborted &&
      error instanceof PipelineCreditsRefusalError
        ? { credits_refusal: error.creditsRefusal }
        : {}),
    });
  }
}
