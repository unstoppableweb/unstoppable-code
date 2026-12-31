import { assertHelperWorkerContext } from '@canopy/desktop-shared/node/lib/helper-worker-context';
import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import {
  buildClaudeThinkingOptions,
  type AgentModelConfig,
  type ResolveEnvironmentRequest,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  type CodexConfig,
  codexServiceTierForModelConfig,
  mapThinkingToReasoningEffort,
} from '@canopy/execution-engine/lib/codex-model-config';
import type { CodexThreadHandle } from '@canopy/execution-engine/node/codex-runtime';
import { prepareCodexReportOnlyThreadParams } from '@canopy/execution-engine/node/codex-runtime/report-only-thread';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  mergeHelperUsage,
  type HelperUsage,
} from '@canopy/execution-engine/lib/helper-usage';
import { runWithTransientAgentRetry } from '@canopy/execution-engine/agent-failures';
import { CLAUDE_SESSION_TITLE_OPT_OUT_ENV } from '@canopy/execution-engine/node/claude-session-title';
import type { AccountProxyQuotaWait } from '../account-proxy/quota-wait';
import { parseStructuredJsonResult } from '@canopy/execution-engine/lib/claude-structured-output';
import {
  claudeNativeMemoryOptions,
  codexNativeMemoryThreadConfig,
} from '@canopy/execution-engine/node/lib/native-memory';
import { readLocalMemoryEnabledPreference } from '../lib/preferences-store';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  getBundledClaudeBinaryPath,
  getBundledRgBinaryPath,
  getEnhancedEnv,
} from './config-paths';
import { codexRuntimeForWorkerRun } from '../codex/runtime-service';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  admitCodexSpeed,
  reportCodexSpeedTurnFailure,
  type CodexSpeedAdmission,
  type CodexSpeedRouteEvidence,
} from '@canopy/core-runtime/node/agent/providers/codex';

const CODEX_THREAD_LEASE_MS = 60 * 60_000;

export interface PipelineAdvisorSdkTurnInput {
  waitForQuotaRecovery?: AccountProxyQuotaWait;
  abortController?: AbortController;
  provider: 'claude' | 'codex';
  providerType?: 'claude' | 'ollama' | 'codex';
  model: string;
  modelConfig?: AgentModelConfig;
  envOverride?: Record<string, string>;
  codexConfig?: CodexConfig;
  codexSpeedRoute?: Pick<
    CodexSpeedRouteEvidence,
    'selectedModel' | 'modelSource' | 'providerType' | 'gateway'
  >;
  thinkingLevel: ThinkingLevel;
  executionDataDir: string;
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, JsonValue>;
  observabilityTaskKey: string;
  workspaceId?: string;
}

export interface PipelineAdvisorSdkTurnResult {
  report: unknown;
  rawText: string;
  sdkSessionId: string;
  usage: HelperUsage;
}

class PipelineAdvisorTurnError extends Error {
  constructor(
    message: string,
    readonly sdkSessionId: string,
    readonly usage: HelperUsage,
  ) {
    super(message);
  }
}

class PipelineAdvisorCodexTurnError extends PipelineAdvisorTurnError {
  constructor(
    message: string,
    sdkSessionId: string,
    readonly retryableStructuredOutput: boolean,
    usage: HelperUsage,
  ) {
    super(message, sdkSessionId, usage);
    this.name = 'PipelineAdvisorCodexTurnError';
  }
}

export async function runPipelineAdvisorSdkTurn(
  input: PipelineAdvisorSdkTurnInput,
): Promise<PipelineAdvisorSdkTurnResult> {
  assertHelperWorkerContext('runPipelineAdvisorSdkTurn');
  return runWithTransientAgentRetry({
    provider: input.provider,
    model: input.model,
    signal: input.abortController?.signal,
    waitForQuotaRecovery: input.waitForQuotaRecovery,
    delaysMs: [],
    runAttempt: (captureEvent) =>
      input.provider === 'claude'
        ? runClaudeAdvisorTurn(input, captureEvent)
        : runCodexAdvisorTurn(input, captureEvent),
  });
}

function resolveAgentEnvironment(
  workspaceId: string | undefined,
): ResolveEnvironmentRequest {
  return workspaceId ? { runtime: 'agent', workspaceId } : { runtime: 'agent' };
}

async function runClaudeAdvisorTurn(
  input: PipelineAdvisorSdkTurnInput,
  captureEvent: (event: unknown) => void,
): Promise<PipelineAdvisorSdkTurnResult> {
  const usage: HelperUsage = {};
  let sdkSessionId = '';
  let rawText = '';
  let structuredOutput: unknown;
  const environment = resolveAgentEnvironment(input.workspaceId);
  const thinkingOptions = buildClaudeThinkingOptions(input.thinkingLevel);
  const localMemoryEnabled = await readLocalMemoryEnabledPreference();
  const env = {
    ...getEnhancedEnv({ environment }),
    ...input.envOverride,
    ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
  };

  const observabilityService = getExecutionObservabilityIngest();
  const observedProvider =
    input.providerType === 'ollama' ? 'ollama' : 'claude';
  if (observedProvider === 'claude') {
    observabilityService.beginClaudeQuery(input.observabilityTaskKey);
  }
  try {
    const events = claudeQuery({
      prompt: input.userPrompt,
      options: {
        cwd: input.executionDataDir,
        model: input.model,
        pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
        spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
        env,
        sandbox: {
          ripgrep: {
            command: getBundledRgBinaryPath(),
          },
        },
        settingSources: [],
        tools: [],
        allowedTools: [],
        strictMcpConfig: true,
        persistSession: false,
        abortController: input.abortController,
        systemPrompt: input.systemPrompt,
        outputFormat: {
          type: 'json_schema',
          schema: input.schema,
        },
        ...thinkingOptions,
        ...claudeNativeMemoryOptions(
          localMemoryEnabled,
          thinkingOptions.settings,
        ),
      },
    });

    for await (const sdkEvent of events) {
      const event: unknown = sdkEvent;
      getExecutionObservabilityIngest().appendTranscriptRecord(
        input.observabilityTaskKey,
        event,
      );
      const eventRecord = toRecord(event);
      if (eventRecord && typeof eventRecord.type === 'string') {
        observabilityService.observeClaudeEvent(
          input.observabilityTaskKey,
          eventRecord,
          observedProvider,
        );
      }
      if (
        eventRecord?.type === 'system' &&
        typeof eventRecord.session_id === 'string' &&
        !sdkSessionId
      ) {
        sdkSessionId = eventRecord.session_id;
      }
      if (eventRecord?.type !== 'result') {
        continue;
      }
      captureClaudeUsage(usage, event);
      if (eventRecord.is_error === true) {
        captureEvent(event);
        const errors = Array.isArray(eventRecord.errors)
          ? eventRecord.errors.filter(
              (value): value is string => typeof value === 'string',
            )
          : [];
        throw new PipelineAdvisorTurnError(
          errors.join('\n') || 'Workflow Advisor Claude turn failed.',
          sdkSessionId,
          usage,
        );
      }
      structuredOutput = eventRecord.structured_output ?? structuredOutput;
      rawText =
        typeof eventRecord.result === 'string' ? eventRecord.result : rawText;
    }
  } catch (error) {
    if (error instanceof PipelineAdvisorTurnError) throw error;
    captureEvent(error);
    throw new PipelineAdvisorTurnError(
      error instanceof Error ? error.message : String(error),
      sdkSessionId,
      usage,
    );
  } finally {
    if (observedProvider === 'claude') {
      observabilityService.endClaudeQuery(input.observabilityTaskKey);
    }
  }

  const report = structuredOutput ?? parseStructuredJsonResult(rawText);
  if (!sdkSessionId) {
    throw new Error(
      'Workflow Advisor Claude turn did not return a session id.',
    );
  }
  if (report === null || report === undefined) {
    throw new Error('Workflow Advisor Claude turn did not return JSON.');
  }
  return { report, rawText, sdkSessionId, usage };
}

async function runCodexAdvisorTurn(
  input: PipelineAdvisorSdkTurnInput,
  captureEvent: (event: unknown) => void,
): Promise<PipelineAdvisorSdkTurnResult> {
  const workspaceEnvironment = resolveCodexRuntimeEnvironmentProfile({
    runtime: 'agent',
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  });
  const route = input.codexSpeedRoute;
  const admission = await admitCodexSpeed(
    readCodexSpeedRecord(input.modelConfig) ?? DEFAULT_CODEX_SPEED,
    {
      selectedModel: route?.selectedModel ?? input.model,
      runtimeModel: input.model,
      ...(route?.modelSource !== undefined
        ? { modelSource: route.modelSource }
        : {}),
      harness: 'codex',
      providerType: route?.providerType ?? null,
      gateway: route?.gateway ?? null,
      codexConfig: input.codexConfig ?? null,
      environment: workspaceEnvironment.environment,
      mockProvider: false,
    },
  );
  const service = codexRuntimeForWorkerRun('pipelineAdvisorSdkTurn');
  const profile = {
    environment: workspaceEnvironment.environment,
    logicalWorkspaceEnvironmentId:
      workspaceEnvironment.logicalWorkspaceEnvironmentId,
    ...(workspaceEnvironment.secretVersionFingerprint
      ? {
          secretVersionFingerprint:
            workspaceEnvironment.secretVersionFingerprint,
        }
      : {}),
  };
  const reportOnly = await prepareCodexReportOnlyThreadParams(
    service.admin(),
    input.executionDataDir,
    {
      ...input.codexConfig,
      service_tier: codexServiceTierForModelConfig(input.modelConfig),
      ...codexNativeMemoryThreadConfig(
        await readLocalMemoryEnabledPreference(),
      ),
    },
    profile,
  );
  const commonParams = {
    model: input.model,
    cwd: input.executionDataDir,
    approvalPolicy: 'never' as const,
    developerInstructions: input.systemPrompt,
    permissions: reportOnly.permissions,
    config: reportOnly.config,
  };
  const capabilitySnapshotId = 'codex-capabilities-empty-v1';
  const startFreshThread = (): Promise<CodexThreadHandle> =>
    service.startThread({
      params: {
        ...commonParams,
        dynamicTools: reportOnly.dynamicTools,
        environments: reportOnly.environments,
        selectedCapabilityRoots: [],
        experimentalRawEvents: false,
        ephemeral: true,
      },
      capabilitySnapshotId,
      capabilityLeaseKind: 'ephemeral',
      capabilityLeaseExpiresAt: new Date(
        Date.now() + CODEX_THREAD_LEASE_MS,
      ).toISOString(),
      profile,
    });
  let thread = await startFreshThread();

  let discardedUsage: HelperUsage = {};
  try {
    let prompt = input.userPrompt;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (attempt > 0) {
          await thread.unsubscribe().catch(() => {});
          thread = await startFreshThread();
        }
        const result = await runCodexStreamedAttempt({
          ...input,
          prompt,
          thread,
          admission,
          captureEvent,
        });
        if (result.report !== null && result.report !== undefined) {
          return {
            ...result,
            usage: mergeHelperUsage(discardedUsage, result.usage),
          };
        }
        discardedUsage = mergeHelperUsage(discardedUsage, result.usage);
      } catch (error) {
        if (
          error instanceof PipelineAdvisorCodexTurnError &&
          error.retryableStructuredOutput &&
          attempt < 2
        ) {
          discardedUsage = mergeHelperUsage(discardedUsage, error.usage);
          prompt = buildCodexStructuredOutputRetryPrompt(
            input.userPrompt,
            error.message,
          );
          continue;
        }
        if (error instanceof PipelineAdvisorTurnError) {
          throw new PipelineAdvisorTurnError(
            error.message,
            error.sdkSessionId,
            mergeHelperUsage(discardedUsage, error.usage),
          );
        }
        captureEvent(error);
        throw new PipelineAdvisorTurnError(
          error instanceof Error ? error.message : String(error),
          thread.threadId,
          discardedUsage,
        );
      }
      prompt = buildCodexStructuredOutputRetryPrompt(
        input.userPrompt,
        'Workflow Advisor Codex turn did not return JSON.',
      );
    }
    throw new PipelineAdvisorTurnError(
      'Workflow Advisor Codex turn did not return JSON.',
      thread.threadId,
      discardedUsage,
    );
  } finally {
    await thread.unsubscribe().catch(() => {});
  }
}

async function runCodexStreamedAttempt(
  args: PipelineAdvisorSdkTurnInput & {
    prompt: string;
    thread: CodexThreadHandle;
    admission: CodexSpeedAdmission;
    captureEvent: (event: unknown) => void;
  },
): Promise<PipelineAdvisorSdkTurnResult> {
  const outcome = await args.thread.runTurn({
    input: [{ type: 'text', text: args.prompt, text_elements: [] }],
    outputSchema: args.schema,
    effort: mapThinkingToReasoningEffort(args.thinkingLevel, args.model),
    signal: args.abortController?.signal,
    onEvent: (event) =>
      getExecutionObservabilityIngest().appendTranscriptRecord(
        args.observabilityTaskKey,
        event,
      ),
  });
  if (outcome.status !== 'completed') {
    args.captureEvent({
      type: 'result',
      is_error: true,
      error: { message: outcome.error, codexErrorInfo: outcome.errorInfo },
    });
    reportCodexSpeedTurnFailure(args.admission, args.model, {
      codexErrorInfo: outcome.errorInfo,
      message: outcome.error,
    });
    const detail = outcome.error ?? `turn ${outcome.status}`;
    const message = `Workflow Advisor Codex turn failed: ${detail}`;
    throw new PipelineAdvisorCodexTurnError(
      message,
      args.thread.threadId,
      isRetryableCodexStructuredOutputMessage(detail),
      outcome.usage,
    );
  }
  const usage = {
    ...outcome.usage,
    messageCount: outcome.finalText ? 1 : 0,
    assistantMessageCount: outcome.finalText ? 1 : 0,
  };
  return {
    report: parseStructuredJsonResult(outcome.finalText),
    rawText: outcome.finalText,
    sdkSessionId: args.thread.threadId,
    usage,
  };
}

function buildCodexStructuredOutputRetryPrompt(
  userPrompt: string,
  failureMessage: string,
): string {
  return [
    userPrompt,
    '',
    `A previous attempt failed JSON Schema validation: ${failureMessage}`,
    'Respond with ONLY a JSON object matching the required output schema. Do not include markdown fences or explanatory text.',
  ].join('\n');
}

function isRetryableCodexStructuredOutputMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('structured output') ||
    lower.includes('json schema') ||
    lower.includes('output schema') ||
    lower.includes('schema validation')
  );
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
    usage.reasoningOutputTokens = readNumberField(
      usageRecord,
      'reasoning_output_tokens',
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

function toRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNumberField(
  record: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = record[field];
  return typeof value === 'number' ? value : undefined;
}
