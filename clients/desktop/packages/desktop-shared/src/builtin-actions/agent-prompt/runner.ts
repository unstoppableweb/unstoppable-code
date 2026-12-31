import type { StandardThinkingLevel } from '@canopy/protocol/thinking';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { query as claudeQuery } from '@anthropic-ai/claude-agent-sdk';
import { parseAgentTranscriptLines } from '@canopy/agent-transcript';
import { redactStructuredValue } from '@canopy/execution-engine/lib/redaction';
import {
  getExecutionHarnessForModel,
  normalizeThinkingForProvider,
  stripOllamaModelPrefix,
  type AgentProviderType,
} from '@canopy/desktop-shared/types';
import {
  setOutput,
  setOutputPathOrWriteFile,
  writeOutputFile,
} from '../_lib/output';
import { runWithActionEnvironment } from '../_lib/action-env';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import {
  classifyAgentFailure,
  type AgentActionFailureMetadata,
} from '@canopy/execution-engine/agent-failures';
import { transcriptHasAgentActivity } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  appendUserOverallPreferencesBlock,
  buildPipelineGlobalInstructionsBlock,
} from '@canopy/execution-engine/lib/global-instructions';
import {
  buildPipelinePromptRecord,
  buildPipelineSystemPromptRecord,
  createTranscriptCapture,
  type TranscriptCapture,
} from '../_lib/agent-transcript';
import {
  AgentSessionStartupTimeoutError,
  withClaudeSessionStartupTimeout,
} from '../_lib/agent-session-startup';
import {
  applyPlanPromptRequirement,
  buildQueryOptions,
  extractClaudeProposedPlan,
  extractClaudeSessionId,
  extractFinalResult,
  getModelProviderInput,
  isFatalSdkEvent,
  parseAgentSecretValuesEnv,
  parseBooleanInput,
  parseClaudeSdkPluginsEnv,
  parseMaxTurns,
  parsePermissionPreset,
  parseSessionId,
  parseSettingSources,
  parseStructuredSchema,
  parseThinkingEffort,
  readPipelineLedgerTools,
  redactNormalizedPreservingFormat,
  redactNormalizedStructuredValue,
  redactNormalizedText,
  resolvePrompt,
  validateStructuredOutputInputs,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';

type AgentActionMode = 'start' | 'resume';

interface CompletedAgentRun {
  rawText: string;
  structured?: unknown;
  proposedPlan?: string;
  sessionId: string;
  transcript: string;
}

class AgentRunFailure extends Error {
  constructor(
    readonly provider: AgentProviderType,
    readonly events: readonly unknown[],
    readonly transcript: string,
    readonly sessionId: string | undefined,
    readonly originalError: unknown,
  ) {
    super(formatErrorDetail(originalError));
    this.name = 'AgentRunFailure';
  }
}

function getActionLabel(mode: AgentActionMode): string {
  return mode === 'resume' ? 'agent-resume' : 'agent-prompt';
}

function createSilentTranscriptCapture(
  secretValues: readonly string[],
): TranscriptCapture {
  const lines: string[] = [];
  return {
    emitRecord(record: unknown): void {
      const redactedRecord =
        secretValues.length === 0
          ? record
          : redactStructuredValue(record, secretValues);
      lines.push(JSON.stringify(redactedRecord));
    },
    serialize(): string {
      return lines.length > 0 ? `${lines.join('\n')}\n` : '';
    },
  };
}

function buildTranscriptCapture(
  streamEvents: boolean,
  secretValues: readonly string[],
): TranscriptCapture {
  return streamEvents
    ? createTranscriptCapture(secretValues)
    : createSilentTranscriptCapture(secretValues);
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function runClaudePath(
  env: NodeJS.ProcessEnv,
  prompt: string,
  schema: Record<string, unknown> | undefined,
  effectiveMaxTurns: number,
  persistSession: boolean,
  actionMode: AgentActionMode,
  provider: 'claude' | 'ollama',
  streamEvents = true,
  thinkingLevel?: StandardThinkingLevel,
  settingSources?: SettingSource[],
): Promise<CompletedAgentRun> {
  const permissionPreset = parsePermissionPreset(env.INPUT_PERMISSION_PRESET);
  const resumeSessionId =
    actionMode === 'resume' ? parseSessionId(env.INPUT_SESSION_ID) : undefined;
  const effectiveSystemPrompt = resumeSessionId
    ? env.INPUT_SYSTEM_PROMPT
    : appendUserOverallPreferencesBlock(
        env.INPUT_SYSTEM_PROMPT,
        buildPipelineGlobalInstructionsBlock(
          getBrandEnv(env, 'PREF_GLOBAL_INSTRUCTIONS_PIPELINES'),
          { harness: provider, model: env.INPUT_MODEL ?? '' },
        ),
      );
  const secretValues = parseAgentSecretValuesEnv(
    getBrandEnv(env, 'AGENT_SECRET_VALUES'),
  );
  const transcript = buildTranscriptCapture(streamEvents, secretValues);
  transcript.emitRecord(
    buildPipelinePromptRecord({
      provider,
      originalText: prompt,
    }),
  );
  const systemPromptRecord = buildPipelineSystemPromptRecord(
    provider,
    effectiveSystemPrompt,
  );
  if (systemPromptRecord) {
    transcript.emitRecord(systemPromptRecord);
  }

  const events: unknown[] = [];
  const shutdownController = new AbortController();
  const stopForShutdown = (): void => shutdownController.abort();
  process.once('SIGTERM', stopForShutdown);
  try {
    const queryResult = claudeQuery({
      prompt,
      options: {
        abortController: shutdownController,
        ...buildQueryOptions({
          cwd: process.cwd(),
          maxTurns: effectiveMaxTurns,
          model:
            provider === 'ollama'
              ? stripOllamaModelPrefix(env.INPUT_MODEL ?? '')
              : (getBrandEnv(env, 'AI_CREDITS_MODEL') ?? env.INPUT_MODEL),
          provider,
          permissionPreset,
          persistSession,
          resumeSessionId,
          settingSources,
          systemPrompt: effectiveSystemPrompt,
          schema,
          thinkingLevel,
          plugins: parseClaudeSdkPluginsEnv(
            getBrandEnv(env, 'CLAUDE_SDK_PLUGINS'),
          ),
          ledgerTools:
            provider === 'claude' ? readPipelineLedgerTools(env) : undefined,
        }),
      },
    });

    for await (const sdkEvent of withClaudeSessionStartupTimeout(
      queryResult,
      env,
      getActionLabel(actionMode),
      actionMode,
    )) {
      const event: unknown = sdkEvent;
      transcript.emitRecord(event);
      events.push(event);

      const fatalError = isFatalSdkEvent(event);
      if (fatalError) {
        throw new Error(
          `Claude SDK fatal error: ${fatalError}. Model: ${env.INPUT_MODEL ?? '(default)'}`,
        );
      }

      if (readRecord(event)?.type === 'result') {
        break;
      }
    }

    if (events.length === 0) {
      if (resumeSessionId) {
        throw new Error(`Failed to resume session "${resumeSessionId}"`);
      }
      throw new Error('Claude SDK stream ended without emitting any events');
    }

    const result = extractFinalResult(events, schema !== undefined);
    const sessionId = extractClaudeSessionId(events);

    return {
      rawText: result.rawText,
      structured: result.structured,
      proposedPlan: extractClaudeProposedPlan(events),
      sessionId,
      transcript: transcript.serialize(),
    };
  } catch (error) {
    let sessionId = resumeSessionId;
    if (!sessionId) {
      try {
        sessionId = extractClaudeSessionId(events);
      } catch {}
    }
    throw new AgentRunFailure(
      provider,
      events,
      transcript.serialize(),
      sessionId,
      error,
    );
  } finally {
    process.removeListener('SIGTERM', stopForShutdown);
  }
}

function normalizeRequestedThinkingLevel(
  thinkingLevel: StandardThinkingLevel | undefined,
  provider: AgentProviderType,
  actionMode: AgentActionMode,
): StandardThinkingLevel | undefined {
  if (!thinkingLevel) {
    return undefined;
  }

  const normalized = normalizeThinkingForProvider(thinkingLevel, provider);
  if (normalized !== thinkingLevel) {
    const providerLabel =
      provider === 'codex'
        ? 'Codex'
        : provider === 'ollama'
          ? 'Ollama'
          : 'Claude';
    process.stderr.write(
      `${getActionLabel(actionMode)}: thinking_effort "${thinkingLevel}" is not supported for ${providerLabel}; using "${normalized}" instead\n`,
    );
  }

  return normalized;
}

function writeAgentOutputs(
  env: NodeJS.ProcessEnv,
  result: CompletedAgentRun,
): void {
  const secretValues = parseAgentSecretValuesEnv(
    getBrandEnv(env, 'AGENT_SECRET_VALUES'),
  );
  const rawText = redactNormalizedPreservingFormat(
    result.rawText,
    secretValues,
  );
  const structured = redactNormalizedStructuredValue(
    result.structured,
    secretValues,
  );
  const proposedPlan =
    result.proposedPlan === undefined
      ? undefined
      : redactNormalizedPreservingFormat(result.proposedPlan, secretValues);

  setOutput('session_id', result.sessionId);
  setOutputPathOrWriteFile(
    'transcript_file',
    getBrandEnv(env, 'LOG_FILE'),
    'transcript.jsonl',
    result.transcript,
  );

  writeOutputFile('text_response_file', 'text-response.txt', rawText);
  setOutput(
    'text_response',
    redactNormalizedText(result.rawText, secretValues),
  );

  if (structured !== undefined) {
    setOutput('json_response', JSON.stringify(structured));
    writeOutputFile(
      'json_response_file',
      'json-response.json',
      `${JSON.stringify(structured, null, 2)}\n`,
    );
  }

  if (proposedPlan) {
    writeOutputFile(
      'proposed_plan_file',
      'proposed-plan.md',
      `${proposedPlan}\n`,
    );
  }
}

function emitTranscript(transcript: string): void {
  if (transcript.length > 0) {
    process.stdout.write(transcript);
  }
}

function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureAccountScope(
  env: NodeJS.ProcessEnv,
  provider: AgentProviderType,
): 'native' | 'ai_credits' | 'local' {
  if (provider === 'ollama') return 'local';
  return getBrandEnv(env, 'AI_CREDITS_MODEL') ? 'ai_credits' : 'native';
}

function findClassifiedAgentRunFailure(
  env: NodeJS.ProcessEnv,
  failures: readonly unknown[],
): AgentRunFailure | undefined {
  return failures.find((failure): failure is AgentRunFailure => {
    if (!(failure instanceof AgentRunFailure)) return false;
    return Boolean(
      classifyAgentFailure({
        provider: failure.provider,
        model: env.INPUT_MODEL,
        accountScope: failureAccountScope(env, failure.provider),
        events: failure.events,
        error: failure.originalError,
      }),
    );
  });
}

function persistAgentRunFailure(
  env: NodeJS.ProcessEnv,
  failure: AgentRunFailure,
): void {
  const secretValues = parseAgentSecretValuesEnv(
    getBrandEnv(env, 'AGENT_SECRET_VALUES'),
  );
  const transcriptFile = writeOutputFile(
    'agent_failure_transcript_file',
    'agent-failure-transcript.jsonl',
    failure.transcript,
  );
  const parsed = parseAgentTranscriptLines(
    failure.transcript.split(/\r?\n/),
    failure.provider,
  );
  const hadAgentActivity = transcriptHasAgentActivity(parsed.messages);
  const classification = classifyAgentFailure({
    provider: failure.provider,
    model: env.INPUT_MODEL,
    accountScope: failureAccountScope(env, failure.provider),
    events: failure.events,
    error: failure.originalError,
  });
  const invariantFailure = hadAgentActivity && !failure.sessionId;
  const message = redactNormalizedPreservingFormat(
    invariantFailure
      ? 'Agent recovery invariant failed: provider activity was captured without a resumable session ID'
      : failure.message,
    secretValues,
  );
  const redactedClassification =
    !invariantFailure && classification
      ? {
          ...classification,
          diagnostic_message: redactNormalizedPreservingFormat(
            classification.diagnostic_message,
            secretValues,
          ),
        }
      : undefined;
  const metadata: AgentActionFailureMetadata = {
    version: 1,
    provider: failure.provider,
    agent_harness:
      (getBrandEnv(env, 'PIPELINE_AGENT_HARNESS') === 'codex'
        ? 'codex'
        : getBrandEnv(env, 'PIPELINE_AGENT_HARNESS') === 'claude'
          ? 'claude'
          : env.INPUT_MODEL
            ? getExecutionHarnessForModel(env.INPUT_MODEL)
            : undefined) ?? 'claude',
    ...(failure.sessionId ? { session_id: failure.sessionId } : {}),
    had_agent_activity: hadAgentActivity,
    transcript_file: transcriptFile,
    ...(redactedClassification
      ? { classification: redactedClassification }
      : {}),
    message,
  };
  writeOutputFile(
    'agent_failure_metadata_file',
    'agent-failure.json',
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
  if (invariantFailure) {
    throw new Error(message);
  }
  throw failure;
}

async function runAgentAction(
  actionMode: AgentActionMode,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const schema = parseStructuredSchema(env.INPUT_STRUCTURED_OUTPUT_SCHEMA);
  const requestedMaxTurns = parseMaxTurns(env.INPUT_MAX_TURNS);
  const requestedThinkingLevel = parseThinkingEffort(env.INPUT_THINKING_EFFORT);
  const requestedSettingSources = parseSettingSources(
    env.INPUT_SETTING_SOURCES,
  );
  const persistSession =
    actionMode === 'resume'
      ? true
      : getBrandEnv(env, 'PIPELINE_AGENT_RECOVERY') === 'true' ||
        parseBooleanInput(env.INPUT_PERSIST_SESSION, 'persist_session', false);
  const prompt = await resolvePrompt({
    prompt: env.INPUT_PROMPT,
    promptFile: env.INPUT_PROMPT_FILE,
  });
  const permissionPreset = parsePermissionPreset(env.INPUT_PERMISSION_PRESET);
  validateStructuredOutputInputs(permissionPreset, schema);
  const promptWithPlanRequirement = applyPlanPromptRequirement(
    prompt,
    permissionPreset,
  );
  const actionLabel = getActionLabel(actionMode);

  const effectiveMaxTurns = schema
    ? Math.max(requestedMaxTurns, 2)
    : requestedMaxTurns;
  if (schema && requestedMaxTurns < 2) {
    process.stderr.write(
      `${actionLabel}: max_turns raised to ${effectiveMaxTurns} (minimum for structured output)\n`,
    );
  }

  if (actionMode === 'resume' && !env.INPUT_MODEL) {
    const claudeThinkingLevel = normalizeRequestedThinkingLevel(
      requestedThinkingLevel,
      'claude',
      actionMode,
    );

    try {
      const result = await runClaudePath(
        env,
        promptWithPlanRequirement,
        schema,
        effectiveMaxTurns,
        persistSession,
        actionMode,
        'claude',
        false,
        claudeThinkingLevel,
        requestedSettingSources,
      );
      emitTranscript(result.transcript);
      writeAgentOutputs(env, result);
      return;
    } catch (claudeError) {
      if (
        claudeError instanceof AgentSessionStartupTimeoutError ||
        (claudeError instanceof AgentRunFailure &&
          claudeError.originalError instanceof AgentSessionStartupTimeoutError)
      ) {
        throw claudeError;
      }
      const classifiedFailure = findClassifiedAgentRunFailure(env, [
        claudeError,
      ]);
      if (classifiedFailure) throw classifiedFailure;
      throw claudeError;
    }
  }

  const provider = getModelProviderInput(env.INPUT_MODEL);
  const configuredHarness = getBrandEnv(env, 'PIPELINE_AGENT_HARNESS');
  const executionHarness =
    configuredHarness === 'claude' || configuredHarness === 'codex'
      ? configuredHarness
      : env.INPUT_MODEL
        ? (getExecutionHarnessForModel(env.INPUT_MODEL) ?? 'claude')
        : 'claude';
  if (executionHarness === 'codex') {
    throw new Error(
      'Codex builtin agent actions require a host CodexPromptRunner; subprocess SDK execution has been removed.',
    );
  }

  const thinkingLevel = normalizeRequestedThinkingLevel(
    requestedThinkingLevel,
    executionHarness,
    actionMode,
  );
  const result = await runClaudePath(
    env,
    promptWithPlanRequirement,
    schema,
    effectiveMaxTurns,
    persistSession,
    actionMode,
    provider === 'ollama' ? 'ollama' : 'claude',
    true,
    thinkingLevel,
    requestedSettingSources,
  );
  writeAgentOutputs(env, result);
}

export async function runAgentPromptAction(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await runWithActionEnvironment(env, async () => {
    try {
      await runAgentAction('start', env);
    } catch (error) {
      if (error instanceof AgentRunFailure) {
        persistAgentRunFailure(env, error);
      }
      throw error;
    }
  });
}

export async function runAgentResumeAction(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await runWithActionEnvironment(env, async () => {
    try {
      await runAgentAction('resume', env);
    } catch (error) {
      if (error instanceof AgentRunFailure) {
        persistAgentRunFailure(env, error);
      }
      throw error;
    }
  });
}
