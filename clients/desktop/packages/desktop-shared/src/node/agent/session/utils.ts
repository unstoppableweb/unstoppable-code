import { mkdir } from 'node:fs/promises';
import {
  agentSessionHostPort,
  type HelperUsage,
  type SessionCodexThreadHandle,
  type SessionExecutionObservabilityIngest,
  type SessionHelperInvocation,
  type SessionDisplacedClaudeTextLaunch,
  type SessionHelperWorkerRequest,
  type SummaryResult,
} from '@canopy/core-runtime/node/agent/session';
import {
  getBundledClaudeBinaryPath,
  getBundledRgBinaryPath,
  getEnhancedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT,
  readClaudeRetrySessionId,
  runWithTransientAgentRetry,
} from '@canopy/execution-engine/agent-failures';
import {
  codexServiceTierForModelConfig,
  mapThinkingToReasoningEffort,
} from '@canopy/execution-engine/lib/codex-model-config';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { readHelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { CLAUDE_SESSION_TITLE_OPT_OUT_ENV } from '@canopy/execution-engine/node/claude-session-title';
import {
  claudeNativeMemoryOptions,
  codexNativeMemoryThreadConfig,
} from '@canopy/execution-engine/node/lib/native-memory';
import { mergeClaudeModAdmissionSettings } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import { claudeManagedSettingsGuard } from '../../claude/claude-managed-settings';
import { SHORT_CHAT_TITLE_SYSTEM_PROMPT } from '@canopy/protocol/generated-names';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { buildHelperInjectedPrompts } from '../../../lib/helper-transcript';
import {
  formatClaudeStreamError,
  StructuredHelperQueryError,
} from '../../../lib/structured-helper-query';
import {
  buildClaudeThinkingOptions,
  clampThinkingLevelForModel,
  DEFAULT_HANDOFF_SUMMARY_MODEL,
  DEFAULT_SUMMARY_FALLBACK_MODEL,
  getExecutionHarnessForModel,
  getModelSource,
  isOllamaServerUnavailableError,
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentModelConfig,
  type AgentProviderType,
  type ThinkingLevel,
} from '../../../types';
import { assertHelperWorkerContext } from '../../lib/helper-worker-context';
import {
  findHandoffModelProblem,
  HandoffModelUnavailableError,
} from '../handoff-summary-model';
import {
  isHelperNoBillingSourceError,
  type HelperNoBillingSourceError,
} from '../helper-no-billing-source';

export type { HelperUsage, SummaryResult };

type CodexThreadHandle = SessionCodexThreadHandle;
type AccountProxyQuotaWait = (
  failure: { readonly resets_at?: string },
  signal?: AbortSignal,
) => Promise<void>;
type DesktopExecutionObservabilityIngest = SessionExecutionObservabilityIngest;
type HelperInvocation = SessionHelperInvocation;

const hf =
  <A extends readonly unknown[], R>(
    select: (
      port: ReturnType<typeof agentSessionHostPort>,
    ) => (...args: A) => R,
  ): ((...args: A) => R) =>
  (...args: A): R =>
    select(agentSessionHostPort())(...args);

const runHelperThroughWorker = <T>(
  request: SessionHelperWorkerRequest<T>,
): Promise<T> =>
  agentSessionHostPort().helperExecution.runHelperThroughWorker<T>(request);
const claudeQuery = hf((p) => p.helperExecution.claudeQuery);
const markObservedHelperTaskAiCreditsRouted = hf(
  (p) => p.helperExecution.markObservedHelperTaskAiCreditsRouted,
);
const isModelBlockedByStoredPolicy = hf((p) => p.isModelBlockedByStoredPolicy);
const readLocalMemoryEnabledPreference = hf(
  (p) => p.readLocalMemoryEnabledPreference,
);
const resolveHelperInvocation = hf(
  (p) => p.helperExecution.resolveHelperInvocation,
);
const resolveHelperWorkOwner = hf(
  (p) => p.helperExecution.resolveHelperWorkOwner,
);
const HANDOFF_SUMMARY_SYSTEM_PROMPT =
  'You are summarizing a chat conversation that will be handed off to a new session. Create a concise summary that gives the receiving assistant full context to continue. Include: key decisions made, current state of work, pending tasks, relevant file paths, and important code changes. Frame this as a briefing for picking up exactly where the last session left off.';

export const HANDOFF_SUMMARY_MODEL = DEFAULT_HANDOFF_SUMMARY_MODEL;

function resolveAgentEnvironment(workspaceId: string | undefined): {
  runtime: 'agent';
  workspaceId?: string;
} {
  return workspaceId ? { runtime: 'agent', workspaceId } : { runtime: 'agent' };
}

async function shouldUseBackgroundTextWorker(
  model: string,
  harness = getExecutionHarnessForModel(model),
  daemonInput: {
    readonly projectId?: string;
    readonly claudeEnvOverride?: Record<string, string>;
  } = {},
): Promise<boolean> {
  if (harness !== 'claude') return false;
  const preferences = await agentSessionHostPort()
    .readPreferencesFile()
    .catch(() => null);
  if (!preferences) return false;
  const helperExecution = agentSessionHostPort().helperExecution;
  const effectivePreferences =
    helperExecution.getEffectiveClaudeWorkerModePreferences(preferences);
  if (effectivePreferences?.canopyBackgroundProcessesMode === 'terminal') {
    return true;
  }
  // CAN-9909 B4 Batch 2: a saved terminal mode converted away from the
  // retained worker still runs eligible text helpers on the daemon runner.
  return (
    preferences.canopyBackgroundProcessesMode === 'terminal' &&
    helperExecution.canRunClaudeTextWorkerOnDaemon?.(daemonInput) === true
  );
}

/**
 * CAN-9909: a Claude text helper a turned-off Claude terminal worker would
 * have run takes the host's displaced launch gate on every attempt: the
 * worker's managed environment and routing for the workspace, never the
 * agent environment, or the gate's typed refusal. `undefined` when no
 * terminal worker was displaced.
 */
async function admitDisplacedClaudeTextLaunch(args: {
  harness: string | undefined;
  cwd: string;
  workspaceId?: string;
  envOverride?: Record<string, string>;
  sessionId?: string;
}): Promise<SessionDisplacedClaudeTextLaunch | undefined> {
  if (args.harness !== 'claude') return undefined;
  return agentSessionHostPort().helperExecution.admitDisplacedClaudeTextLaunch({
    cwd: args.cwd,
    ...(args.workspaceId !== undefined
      ? { workspaceId: args.workspaceId }
      : {}),
    ...(args.envOverride ? { trustedEnvOverride: args.envOverride } : {}),
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
  });
}

/**
 * The query options a displaced text launch sets: the gate's environment,
 * and its Mod admission merged over the attempt's native-memory settings.
 */
function displacedClaudeTextQueryOptions(
  launch: SessionDisplacedClaudeTextLaunch,
  nativeMemory: ReturnType<typeof claudeNativeMemoryOptions>,
): {
  env: Record<string, string>;
  settings?: NonNullable<
    ReturnType<typeof claudeNativeMemoryOptions>['settings']
  >;
  plugins?: Array<{ type: 'local'; path: string }>;
} {
  const admission = launch.claudeModAdmission;
  return {
    env: { ...launch.env },
    ...(admission?.settings
      ? {
          settings: mergeClaudeModAdmissionSettings(
            nativeMemory.settings ?? {},
            admission.settings,
          ),
        }
      : {}),
    ...(admission && admission.plugins.length > 0
      ? { plugins: admission.plugins.map((plugin) => ({ ...plugin })) }
      : {}),
  };
}

/**
 * CAN-9909: the text-only policy a Claude terminal worker applied to a text
 * helper (no tools, settings sources or MCP servers, ScheduleWakeup denied),
 * plus the managed settings guard the displaced launch gate applies.
 */
function displacedTextOnlyQueryOptions(): {
  settingSources: [];
  tools: [];
  allowedTools: [];
  disallowedTools: string[];
  mcpServers: Record<string, never>;
  extraArgs: Record<string, string | null>;
  managedSettings: ReturnType<typeof claudeManagedSettingsGuard>;
} {
  return {
    settingSources: [],
    tools: [],
    allowedTools: [],
    disallowedTools: ['ScheduleWakeup'],
    mcpServers: {},
    extraArgs: { 'strict-mcp-config': null },
    managedSettings: claudeManagedSettingsGuard(),
  };
}

async function runBackgroundTextWorker(options: {
  waitForQuotaRecovery?: AccountProxyQuotaWait;
  kind: string;
  label: string;
  cwd: string;
  model: string;
  prompt: string;
  systemPrompt: string;
  thinkingLevel?: ThinkingLevel;
  workspaceId?: string;
  claudeEnvOverride?: Record<string, string>;
  maxTurns: number;
  provider: AgentProviderType;
  observabilityTaskKey?: string;
}): Promise<SummaryResult> {
  assertHelperWorkerContext('runBackgroundTextWorker');
  let resumeSessionId: string | undefined;
  updateHelperRetryMetadata(options.observabilityTaskKey, { attempt: 1 });
  return runWithTransientAgentRetry({
    waitForQuotaRecovery: options.waitForQuotaRecovery,
    provider: options.provider,
    model: options.model,
    runAttempt: async (captureEvent) => {
      const queryId =
        options.provider === 'claude'
          ? options.observabilityTaskKey
          : undefined;
      const observabilityService = queryId
        ? getObservabilityIngest()
        : undefined;
      if (queryId && observabilityService) {
        observabilityService.beginClaudeQuery(
          queryId,
          resumeSessionId
            ? { sessionId: resumeSessionId, fork: false }
            : undefined,
        );
      }

      try {
        const result =
          await agentSessionHostPort().helperExecution.runClaudeWorker<string>({
            kind: options.kind,
            label: options.label,
            cwd: options.cwd,
            systemPrompt: options.systemPrompt,
            prompt: resumeSessionId
              ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
              : options.prompt,
            model: options.model,
            thinkingLevel: options.thinkingLevel,
            permission: {
              permissionMode: 'bypassPermissions',
              allowDangerouslySkipPermissions: true,
              tools: [],
              allowedTools: [],
            },
            // Summary workers are unattended and their permission preset exposes
            // no tools, so they must not enter an unanswerable Ask-mode prompt.
            approvalMode: 'full-access',
            settingSources: [],
            maxTurns: options.maxTurns,
            claudeEnvOverride: options.claudeEnvOverride,
            projectId: options.workspaceId,
            ...(resumeSessionId ? { resumeSessionId } : {}),
          });
        for (const line of (result.transcriptJsonl ?? '')
          .split('\n')
          .filter(Boolean)) {
          const event: unknown = JSON.parse(line);
          captureEvent(event);
          if (options.provider === 'claude' || options.provider === 'ollama') {
            appendProviderHelperTranscriptEvent(
              options.observabilityTaskKey,
              event,
              options.provider,
            );
          } else {
            appendHelperTranscriptEvent(options.observabilityTaskKey, event);
          }
        }
        if (result.sessionStarted) {
          resumeSessionId = result.sessionId;
          updateHelperRetryMetadata(options.observabilityTaskKey, {
            sdkSessionId: result.sessionId,
          });
        }
        if (result.status !== 'success') {
          throw new StructuredHelperQueryError(
            result.finalText.trim() ||
              `Background text worker ended with status ${result.status}.`,
            result.usage,
          );
        }
        return {
          text: result.finalText,
          usage: result.usage,
        };
      } finally {
        if (queryId && observabilityService) {
          observabilityService.endClaudeQuery(queryId);
        }
      }
    },
    onRetry: (notice) =>
      updateHelperRetryMetadata(options.observabilityTaskKey, {
        attempt: notice.nextAttempt,
      }),
  });
}

/**
 * Merge an optional Claude-mock env override onto the base enhanced env for the
 * archive/handoff summary helpers, and turn off the CLI's session title request.
 * These helpers do not flow through `resolveClaudeCompatibleInvocation`, so
 * without this merge they would still hit the real Anthropic endpoint under an
 * E2E build. Pure (no gate, no `process.env` read) so it is unit-testable
 * directly — jest bakes `__CANOPY_E2E__ === false`, so the gated call site that
 * supplies `override` can never run under jest.
 */
export function buildSummaryHelperEnv(
  baseEnv: Record<string, string | undefined>,
  override: Record<string, string> | undefined,
): Record<string, string | undefined> {
  return {
    ...baseEnv,
    ...override,
    ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
  };
}

function getObservabilityIngest(): DesktopExecutionObservabilityIngest {
  return agentSessionHostPort().getExecutionObservabilityIngest();
}

/**
 * Chat/archive/handoff summaries all ship raw conversation text to an
 * explicitly configured helper model, so an organization model policy applies
 * here exactly as it does to an interactive chat turn. These are
 * non-interactive background helpers, so a blocked model is refused rather than
 * silently swapped for an allowed one.
 */
const SUMMARY_MODEL_POLICY_REFUSAL =
  'Summary generation was skipped: this model is blocked by your organization policy.';
const SUMMARY_EMPTY_OUTPUT_FALLBACK =
  'Summary generation returned no usable text.';
const SUMMARY_UNSUPPORTED_HARNESS_FALLBACK =
  'Summary generation was skipped: this model keeps a native session on disk, which workflow chats do not allow.';

// Word-internal punctuation stays (`node-gyp`, `v2.0`, `CI/CD`, `don't`), as
// do trailing `+` and `#` (`C++`, `C#`). Other punctuation becomes a word
// break, so `my_func` reads as `my func`.
const TITLE_DISALLOWED_CHARACTERS = new RegExp(
  "[^\\p{L}\\p{M}\\p{N}\\s.+#/'’-]",
  'gu',
);
const TITLE_LEADING_PUNCTUATION = new RegExp("(^|\\s)[.+#/'’-]+", 'gu');
const TITLE_TRAILING_PUNCTUATION = new RegExp("[./'’-]+(?=\\s|$)", 'gu');
const TITLE_LETTER_OR_NUMBER = new RegExp('[\\p{L}\\p{N}]', 'u');

/** Bound code points, retaining whole words whenever a boundary is available. */
function conciseChatTitle(raw: string): string {
  const normalized = raw
    .replace(TITLE_DISALLOWED_CHARACTERS, ' ')
    .replace(TITLE_LEADING_PUNCTUATION, '$1')
    .replace(TITLE_TRAILING_PUNCTUATION, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!TITLE_LETTER_OR_NUMBER.test(normalized)) return '';
  const characters = Array.from(normalized);
  if (characters.length <= 40) return normalized;
  const prefix = characters.slice(0, 40).join('');
  const boundary = prefix.lastIndexOf(' ');
  return (
    characters[40] === ' ' || boundary < 1 ? prefix : prefix.slice(0, boundary)
  ).trim();
}

function chatTitleFallback(firstPrompt: string): string {
  return conciseChatTitle(firstPrompt) || 'Attachment conversation';
}

function sanitizeSummary(
  raw: string,
  fallback: string,
  purpose?: 'chat-title',
): Pick<SummaryResult, 'text' | 'fallback'> {
  if (purpose === 'chat-title') {
    const text = conciseChatTitle(raw);
    return text
      ? { text }
      : {
          text: chatTitleFallback(fallback),
          fallback: { reason: SUMMARY_EMPTY_OUTPUT_FALLBACK },
        };
  }
  const sanitized = raw
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (sanitized) {
    return { text: sanitized.slice(0, 100) };
  }
  return {
    text: fallback.slice(0, 100),
    fallback: { reason: SUMMARY_EMPTY_OUTPUT_FALLBACK },
  };
}

/**
 * Record the refusal on the caller-started Audit Trail entry so it reads as a
 * refusal instead of a zero-token success. `finalizeObservedTask` is
 * idempotent, so a later finalize from the caller is a no-op.
 */
function recordSummaryPolicyRefusal(taskKey: string | undefined): void {
  if (!taskKey) {
    return;
  }

  getObservabilityIngest().finalizeObservedTask(
    taskKey,
    'failure',
    SUMMARY_MODEL_POLICY_REFUSAL,
  );
}

/**
 * Finalize a helper's audit entry as `cancelled` when it was skipped because
 * its provider is signed out with no billing source (CAN-7062). The Audit
 * Trail has no skipped status; the reason line says why.
 */
function recordHelperNoBillingSourceSkip(
  taskKey: string | undefined,
  error: HelperNoBillingSourceError,
): void {
  if (!taskKey) {
    return;
  }
  getObservabilityIngest().finalizeObservedTask(
    taskKey,
    'cancelled',
    error.message,
  );
}

function seedHelperTranscript(
  taskKey: string | undefined,
  options: {
    provider: AgentProviderType;
    originalText: string;
    submittedText: string;
    systemPrompt: string;
  },
): void {
  if (!taskKey) {
    return;
  }

  getObservabilityIngest().seedTranscript(taskKey, {
    provider: options.provider,
    originalText: options.originalText,
    submittedText: options.submittedText,
    planMode: false,
    injectedPrompts: buildHelperInjectedPrompts(
      options.provider,
      options.systemPrompt,
    ),
  });
}

function appendHelperTranscriptEvent(
  taskKey: string | undefined,
  event: unknown,
): void {
  if (!taskKey) {
    return;
  }

  getObservabilityIngest().appendTranscriptRecord(taskKey, event);
}

const CLAUDE_OBSERVABLE_EVENT_TYPES = new Set([
  'assistant',
  'user',
  'system',
  'result',
  'conversation_reset',
]);

function isClaudeObservableEvent(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    CLAUDE_OBSERVABLE_EVENT_TYPES.has(value.type)
  );
}

function appendProviderHelperTranscriptEvent(
  taskKey: string | undefined,
  event: unknown,
  provider: AgentProviderType,
): void {
  appendHelperTranscriptEvent(taskKey, event);
  if (
    !taskKey ||
    !isClaudeObservableEvent(event) ||
    (provider !== 'claude' && provider !== 'ollama')
  ) {
    return;
  }

  getObservabilityIngest().observeClaudeEvent(taskKey, event, provider);
}

function updateHelperRetryMetadata(
  taskKey: string | undefined,
  patch: { attempt?: number; sdkSessionId?: string },
): void {
  if (!taskKey) {
    return;
  }
  getObservabilityIngest().updateObservedTask(taskKey, patch);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === 'number' ? value : undefined;
}

async function collectClaudeTextAndUsage(
  queryResult: AsyncIterable<unknown>,
  provider: AgentProviderType,
  observabilityTaskKey?: string,
  captureEvent?: (event: unknown) => void,
  rememberSessionId?: (sessionId: string) => void,
): Promise<{ text: string; usage: HelperUsage }> {
  let text = '';
  let resultText = '';
  const usage: HelperUsage = {};
  let assistantMessages = 0;
  let pendingErrorMessage: string | undefined;

  for await (const event of queryResult) {
    captureEvent?.(event);
    appendProviderHelperTranscriptEvent(observabilityTaskKey, event, provider);
    const sessionId = readClaudeRetrySessionId(event);
    if (sessionId) {
      rememberSessionId?.(sessionId);
      updateHelperRetryMetadata(observabilityTaskKey, {
        sdkSessionId: sessionId,
      });
    }
    if (!isRecord(event)) {
      const streamError = formatClaudeStreamError(event);
      if (streamError) {
        pendingErrorMessage ??= streamError;
      }
      continue;
    }

    if (event.type === 'assistant') {
      assistantMessages += 1;
      if (isRecord(event.message)) {
        const content = event.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              isRecord(block) &&
              block.type === 'text' &&
              typeof block.text === 'string'
            ) {
              text += block.text;
            }
          }
        }
      }
    }
    if (event.type === 'result') {
      if (typeof event.result === 'string') {
        resultText = event.result;
      }
      if (isRecord(event.usage)) {
        usage.inputTokens = readNumber(event.usage, 'input_tokens');
        usage.outputTokens = readNumber(event.usage, 'output_tokens');
        usage.cacheReadInputTokens = readNumber(
          event.usage,
          'cache_read_input_tokens',
        );
        usage.cacheCreationInputTokens = readNumber(
          event.usage,
          'cache_creation_input_tokens',
        );
      }
      if (typeof event.total_cost_usd === 'number') {
        usage.totalCostUsd = event.total_cost_usd;
      }
    }
    const streamError = formatClaudeStreamError(event);
    if (streamError) {
      if (event.type !== 'result') {
        pendingErrorMessage ??= streamError;
        continue;
      }
      const effectiveAssistantMessages = Math.max(assistantMessages, 1);
      usage.messageCount = effectiveAssistantMessages;
      usage.assistantMessageCount = effectiveAssistantMessages;
      throw new StructuredHelperQueryError(streamError, usage);
    }
    if (event.type === 'result' && pendingErrorMessage) {
      const effectiveAssistantMessages = Math.max(assistantMessages, 1);
      usage.messageCount = effectiveAssistantMessages;
      usage.assistantMessageCount = effectiveAssistantMessages;
      throw new StructuredHelperQueryError(pendingErrorMessage, usage);
    }
  }

  const effectiveAssistantMessages = Math.max(
    assistantMessages,
    resultText ? 1 : 0,
  );
  usage.messageCount = effectiveAssistantMessages;
  usage.assistantMessageCount = effectiveAssistantMessages;

  if (pendingErrorMessage) {
    throw new StructuredHelperQueryError(pendingErrorMessage, usage);
  }
  return { text: text || resultText, usage };
}

async function runObservedClaudeQuery(
  queryId: string | undefined,
  provider: AgentProviderType,
  resumeSessionId: string | undefined,
  createQuery: () => AsyncIterable<unknown>,
  captureEvent?: (event: unknown) => void,
  rememberSessionId?: (sessionId: string) => void,
): Promise<{ text: string; usage: HelperUsage }> {
  assertHelperWorkerContext('runObservedClaudeQuery');
  const observabilityService =
    queryId && provider === 'claude' ? getObservabilityIngest() : undefined;
  if (queryId && provider === 'claude' && observabilityService) {
    observabilityService.beginClaudeQuery(
      queryId,
      resumeSessionId ? { sessionId: resumeSessionId, fork: false } : undefined,
    );
  }

  try {
    return await collectClaudeTextAndUsage(
      createQuery(),
      provider,
      queryId,
      captureEvent,
      rememberSessionId,
    );
  } finally {
    if (queryId && provider === 'claude' && observabilityService) {
      observabilityService.endClaudeQuery(queryId);
    }
  }
}

async function generateChatSummaryWithClaude(
  userMessage: string,
  model: string,
  cwd: string,
  requestedThinking: ThinkingLevel,
  workspaceId?: string,
  workOwner?: WorkOwner | null,
  observabilityTaskKey?: string,
  purpose?: 'chat-title',
): Promise<SummaryResult> {
  // Scope the user-supplied-credential guard to the SAME environment this
  // helper spawns with (`resolveAgentEnvironment(workspaceId)` below). A
  // workspace Environments assignment replaces the global one, so resolving
  // without the workspace can miss a per-workspace provider key that is live at
  // spawn — and routing would then blank it and bill credits (ECW-9091).
  const invocation = await resolveHelperInvocation(model, undefined, {
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workOwner !== undefined ? { workOwner } : {}),
  });
  try {
    const thinkingLevel = clampThinkingLevelForModel(
      requestedThinking,
      invocation.resolvedModel ?? model,
      invocation.providerType,
      invocation.aiCreditsRouted,
    );
    if (observabilityTaskKey) {
      markObservedHelperTaskAiCreditsRouted(
        observabilityTaskKey,
        invocation.aiCreditsRouted,
        invocation.accountProxyRouted === true,
      );
    }
    const submittedPrompt = `<user_message_to_summarize>${userMessage}</user_message_to_summarize>`;
    const environment = resolveAgentEnvironment(workspaceId);
    seedHelperTranscript(observabilityTaskKey, {
      provider: invocation.providerType,
      originalText: userMessage,
      submittedText: submittedPrompt,
      systemPrompt: SHORT_CHAT_TITLE_SYSTEM_PROMPT,
    });
    // Workflow assistant titles keep no native session on disk, so they skip
    // the terminal worker and never resume a failed attempt.
    const persistNativeSession = workspaceId !== PIPELINE_EDITOR_PROJECT_ID;
    if (
      persistNativeSession &&
      (await shouldUseBackgroundTextWorker(model, undefined, {
        projectId: workspaceId,
        claudeEnvOverride: invocation.envOverride,
      }))
    ) {
      const result = await runBackgroundTextWorker({
        kind: 'chat_summary',
        label: 'Chat Summary',
        cwd,
        model: invocation.sdkModel ?? model,
        prompt: submittedPrompt,
        systemPrompt: SHORT_CHAT_TITLE_SYSTEM_PROMPT,
        thinkingLevel,
        workspaceId,
        claudeEnvOverride: invocation.envOverride,
        waitForQuotaRecovery: invocation.waitForQuotaRecovery,
        maxTurns: 2,
        provider: invocation.providerType,
        observabilityTaskKey,
      });
      return {
        ...sanitizeSummary(result.text, userMessage, purpose),
        usage: result.usage,
      };
    }
    const thinkingOptions = buildClaudeThinkingOptions(thinkingLevel);
    const effectiveModel = invocation.sdkModel ?? model;
    const localMemoryEnabled = await readLocalMemoryEnabledPreference();
    let resumeSessionId: string | undefined;
    updateHelperRetryMetadata(observabilityTaskKey, { attempt: 1 });
    const result = await runWithTransientAgentRetry({
      waitForQuotaRecovery: invocation.waitForQuotaRecovery,
      provider: invocation.providerType,
      model: effectiveModel,
      runAttempt: async (captureEvent) => {
        const nativeMemory = claudeNativeMemoryOptions(
          localMemoryEnabled,
          thinkingOptions.settings,
        );
        // Titles a worker never ran (no native session) keep this path.
        const displaced = persistNativeSession
          ? await admitDisplacedClaudeTextLaunch({
              harness: getExecutionHarnessForModel(model),
              cwd,
              ...(workspaceId !== undefined ? { workspaceId } : {}),
              ...(invocation.envOverride
                ? { envOverride: invocation.envOverride }
                : {}),
              ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
            })
          : undefined;
        try {
          return await runObservedClaudeQuery(
            observabilityTaskKey,
            invocation.providerType,
            resumeSessionId,
            () =>
              claudeQuery({
                prompt: resumeSessionId
                  ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
                  : submittedPrompt,
                options: {
                  model: effectiveModel,
                  maxTurns: 2,
                  cwd,
                  pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
                  useOffMainSpawn: true,
                  env: {
                    ...getEnhancedEnv({ environment }),
                    ...(invocation.envOverride ?? {}),
                    ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
                  },
                  sandbox: {
                    ripgrep: {
                      command: getBundledRgBinaryPath(),
                    },
                  },
                  settingSources: [],
                  tools: [],
                  allowedTools: [],
                  mcpServers: {},
                  extraArgs: {
                    'strict-mcp-config': null,
                    ...(thinkingOptions.extraArgs ?? {}),
                  },
                  systemPrompt: SHORT_CHAT_TITLE_SYSTEM_PROMPT,
                  thinking: thinkingOptions.thinking,
                  ...(thinkingOptions.effort
                    ? { effort: thinkingOptions.effort }
                    : {}),
                  // Merge with the thinking settings (Ultra sets `ultracode`) so the
                  // spread cannot drop the native-memory suppression applied while
                  // local memory is enabled (CAN-1969).
                  ...nativeMemory,
                  ...(displaced
                    ? displacedClaudeTextQueryOptions(displaced, nativeMemory)
                    : {}),
                  ...(resumeSessionId ? { resume: resumeSessionId } : {}),
                  ...(persistNativeSession ? {} : { persistSession: false }),
                },
              }),
            captureEvent,
            (sessionId) => {
              if (persistNativeSession) resumeSessionId = sessionId;
            },
          );
        } finally {
          displaced?.dispose();
        }
      },
      onRetry: (notice) =>
        updateHelperRetryMetadata(observabilityTaskKey, {
          attempt: notice.nextAttempt,
        }),
    });

    return {
      ...sanitizeSummary(result.text, userMessage, purpose),
      usage: result.usage,
    };
  } finally {
    invocation.dispose?.();
  }
}

async function generateChatSummaryWithCodex(
  userMessage: string,
  model: string,
  cwd: string,
  thinkingLevel: ThinkingLevel,
  workspaceId?: string,
  workOwner?: WorkOwner | null,
  observabilityTaskKey?: string,
  modelConfig?: AgentModelConfig,
  purpose?: 'chat-title',
): Promise<SummaryResult> {
  const invocation = await resolveHelperInvocation(model, undefined, {
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(workOwner !== undefined ? { workOwner } : {}),
  });
  try {
    const result = await runCodexHelperText(invocation, {
      model,
      cwd,
      thinkingLevel,
      workspaceId,
      observabilityTaskKey,
      modelConfig,
      originalText: userMessage,
      submittedPrompt: `<user_message_to_summarize>${userMessage}</user_message_to_summarize>`,
      systemPrompt: SHORT_CHAT_TITLE_SYSTEM_PROMPT,
    });
    return {
      ...sanitizeSummary(result.text, userMessage, purpose),
      usage: result.usage,
    };
  } finally {
    invocation.dispose?.();
  }
}

async function runCodexHelperText(
  invocation: HelperInvocation,
  options: {
    model: string;
    cwd: string;
    thinkingLevel: ThinkingLevel;
    reasoningContext?: { model: string; aiCreditsRouted: boolean };
    permissionMode?: 'report-only';
    workspaceId?: string;
    observabilityTaskKey?: string;
    modelConfig?: AgentModelConfig;
    originalText: string;
    submittedPrompt: string;
    systemPrompt: string;
  },
): Promise<SummaryResult> {
  assertHelperWorkerContext('runCodexHelperText');
  const {
    model,
    cwd,
    thinkingLevel,
    workspaceId,
    observabilityTaskKey,
    modelConfig,
    originalText,
    submittedPrompt,
    systemPrompt,
  } = options;
  let handle: CodexThreadHandle | undefined;
  try {
    if (observabilityTaskKey) {
      markObservedHelperTaskAiCreditsRouted(
        observabilityTaskKey,
        invocation.aiCreditsRouted,
        invocation.accountProxyRouted === true,
      );
    }
    const workspaceEnvironment =
      agentSessionHostPort().helperExecution.resolveCodexRuntimeEnvironmentProfile(
        {
          runtime: 'agent',
          ...(workspaceId ? { workspaceId } : {}),
        },
      );
    const mock = resolveCodexMockAppServerOverride();
    const effectiveModel = invocation.sdkModel ?? model;
    // Admit the exact requested speed from the resolved invocation before any
    // transcript, thread, or turn. A rejection reaches `generateChatSummary`'s
    // existing fallback; no other speed is attempted.
    const admission =
      await agentSessionHostPort().helperExecution.admitCodexSpeed(
        readCodexSpeedRecord(modelConfig) ?? DEFAULT_CODEX_SPEED,
        {
          selectedModel: model,
          runtimeModel: effectiveModel,
          modelSource: invocation.source,
          harness: invocation.harness,
          providerType: invocation.providerType,
          gateway: invocation.aiCreditsRouted ? 'ai-credits' : null,
          codexConfig: invocation.codexConfig ?? null,
          environment: {
            ...workspaceEnvironment.environment,
            ...(invocation.envOverride ?? {}),
          },
          mockProvider: mock !== undefined,
        },
      );
    seedHelperTranscript(observabilityTaskKey, {
      provider: invocation.providerType,
      originalText,
      submittedText: submittedPrompt,
      systemPrompt: systemPrompt,
    });
    const params = {
      cwd,
      model: effectiveModel,
      approvalPolicy: 'never' as const,
      developerInstructions: systemPrompt,
      selectedCapabilityRoots: [],
      experimentalRawEvents: false,
      ephemeral: true,
      config: {
        service_tier: codexServiceTierForModelConfig(modelConfig),
        ...(invocation.codexConfig ?? {}),
        // Merged last so no override spread can drop the native-memory
        // suppression applied while local memory is enabled (CAN-1969).
        ...codexNativeMemoryThreadConfig(
          await readLocalMemoryEnabledPreference(),
        ),
      } satisfies NonNullable<ThreadStartParams['config']>,
    };
    const profile = {
      environment: {
        ...workspaceEnvironment.environment,
        ...(invocation.envOverride ?? {}),
        ...(mock?.env ?? {}),
      },
      configArgs: mock?.configArgs ?? [],
      logicalWorkspaceEnvironmentId:
        workspaceEnvironment.logicalWorkspaceEnvironmentId,
      ...(workspaceEnvironment.secretVersionFingerprint
        ? {
            secretVersionFingerprint:
              workspaceEnvironment.secretVersionFingerprint,
          }
        : {}),
      ...(mock ? { mockProviderId: 'canopy-e2e' } : {}),
    };
    const reportOnlyParams =
      options.permissionMode === 'report-only'
        ? await agentSessionHostPort().helperExecution.prepareCodexReportOnlyThread(
            cwd,
            params.config,
            profile,
          )
        : undefined;
    updateHelperRetryMetadata(observabilityTaskKey, { attempt: 1 });
    return await runWithTransientAgentRetry({
      waitForQuotaRecovery: invocation.waitForQuotaRecovery,
      provider: 'codex',
      model: effectiveModel,
      runAttempt: async (captureEvent) => {
        const continuing = handle !== undefined;
        handle ??= await agentSessionHostPort()
          .helperExecution.codexRuntimeForWorkerRun('runCodexHelperText')
          .startThread({
            params: {
              ...params,
              ...(reportOnlyParams ?? { sandbox: 'read-only' as const }),
            },
            capabilitySnapshotId: 'codex-capabilities-empty-v1',
            capabilityLeaseKind: 'ephemeral',
            capabilityLeaseExpiresAt: new Date(
              Date.now() + 60 * 60_000,
            ).toISOString(),
            profile,
          });
        updateHelperRetryMetadata(observabilityTaskKey, {
          sdkSessionId: handle.threadId,
        });
        const outcome = await handle.runTurn({
          input: [
            {
              type: 'text',
              text: continuing
                ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
                : submittedPrompt,
              text_elements: [],
            },
          ],
          effort: mapThinkingToReasoningEffort(
            thinkingLevel,
            options.reasoningContext?.model ?? effectiveModel,
            options.reasoningContext?.aiCreditsRouted ?? false,
          ),
          onEvent: (event) => {
            captureEvent(event);
            appendHelperTranscriptEvent(observabilityTaskKey, event);
          },
        });
        if (outcome.status !== 'completed') {
          admission.reportTurnFailure(effectiveModel, {
            codexErrorInfo: outcome.errorInfo,
            message: outcome.error,
          });
          throw new StructuredHelperQueryError(
            outcome.error ?? `Codex summary ${outcome.status}`,
            outcome.usage ?? {},
          );
        }
        return {
          text: outcome.finalText,
          usage: {
            ...(outcome.usage ?? {}),
            messageCount: outcome.finalText ? 1 : 0,
            assistantMessageCount: outcome.finalText ? 1 : 0,
          },
        };
      },
      onRetry: (notice) =>
        updateHelperRetryMetadata(observabilityTaskKey, {
          attempt: notice.nextAttempt,
        }),
    });
  } finally {
    await handle?.delete().catch(() => undefined);
  }
}

export async function generateChatSummary(
  userMessage: string,
  options?: {
    model?: string;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    workspaceId?: string;
    /** Owner inherited from the chat that queued this summary. */
    workOwner?: WorkOwner | null;
    observabilityTaskKey?: string;
    modelConfig?: AgentModelConfig;
    /** Initial chat naming only; Ledger and other summaries keep their defaults. */
    purpose?: 'chat-title';
  },
): Promise<SummaryResult> {
  if (options?.purpose === 'chat-title' && !userMessage.trim()) {
    return {
      text: chatTitleFallback(userMessage),
      usage: {},
      fallback: { reason: SUMMARY_EMPTY_OUTPUT_FALLBACK },
    };
  }
  const requestedModel = options?.model ?? 'haiku';
  // A local-only build never launches Codex for a background summary unless
  // the person connected Codex: unconnected, it reaches OpenAI on its own.
  // The Claude fallback is the same default an install without Codex gets.
  const effectiveModel =
    getExecutionHarnessForModel(requestedModel) === 'codex' &&
    !agentSessionHostPort().allowsAutomaticCall('helpers.unconnected-codex') &&
    agentSessionHostPort().peekProviderNativeAuthAvailability().codex !== true
      ? DEFAULT_SUMMARY_FALLBACK_MODEL
      : requestedModel;
  const effectiveThinking = options?.thinkingLevel ?? 'off';
  const effectiveCwd = options?.cwd ?? process.cwd();
  const hasBoundWorkOwner =
    options !== undefined &&
    Object.prototype.hasOwnProperty.call(options, 'workOwner');
  const workOwner = hasBoundWorkOwner
    ? (options?.workOwner ?? null)
    : undefined;

  // Refuse before any provider work so no conversation text reaches a blocked
  // model. The truncated user message is the same graceful fallback this helper
  // already returns when generation fails.
  const policyOwner = await resolveHelperWorkOwner({
    ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(hasBoundWorkOwner ? { workOwner } : {}),
  });
  if (await isModelBlockedByStoredPolicy(effectiveModel, policyOwner)) {
    return {
      text:
        options?.purpose === 'chat-title'
          ? chatTitleFallback(userMessage)
          : userMessage.slice(0, 100),
      usage: {},
      fallback: { reason: SUMMARY_MODEL_POLICY_REFUSAL },
    };
  }

  const summaryHarness = getExecutionHarnessForModel(effectiveModel);
  if (
    options?.workspaceId === PIPELINE_EDITOR_PROJECT_ID &&
    summaryHarness !== 'claude' &&
    summaryHarness !== 'codex'
  ) {
    // Only Claude and Codex can generate a workflow chat's title without
    // keeping a native session on disk.
    return {
      text:
        options.purpose === 'chat-title'
          ? chatTitleFallback(userMessage)
          : userMessage.slice(0, 100),
      usage: {},
      fallback: { reason: SUMMARY_UNSUPPORTED_HARNESS_FALLBACK },
    };
  }

  try {
    await mkdir(effectiveCwd, { recursive: true });
    if (summaryHarness === 'codex') {
      return await runHelperThroughWorker({
        kind: 'chat_summary',
        model: effectiveModel,
        scope: { workspaceId: options?.workspaceId },
        origin: 'system',
        workOwner: policyOwner,
        launch: async () =>
          generateChatSummaryWithCodex(
            userMessage,
            effectiveModel,
            effectiveCwd,
            effectiveThinking,
            options?.workspaceId,
            workOwner,
            options?.observabilityTaskKey,
            options?.modelConfig,
            options?.purpose,
          ),
        usageOf: (r) => r.usage,
      });
    }
    return await runHelperThroughWorker({
      kind: 'chat_summary',
      model: effectiveModel,
      scope: { workspaceId: options?.workspaceId },
      origin: 'system',
      workOwner: policyOwner,
      launch: async () =>
        generateChatSummaryWithClaude(
          userMessage,
          effectiveModel,
          effectiveCwd,
          effectiveThinking,
          options?.workspaceId,
          workOwner,
          options?.observabilityTaskKey,
          options?.purpose,
        ),
      usageOf: (r) => r.usage,
    });
  } catch (err) {
    if (isHelperNoBillingSourceError(err)) {
      // Not started: the provider is signed out and nothing pays for the
      // helper (CAN-7062). Not retryable within this turn, and `skipped` keeps
      // the fallback from being stored as the final title, so a turn after
      // sign-in names the chat.
      return {
        text:
          options?.purpose === 'chat-title'
            ? chatTitleFallback(userMessage)
            : userMessage.slice(0, 100),
        usage: {},
        fallback: { reason: err.message, skipped: true },
      };
    }
    const reason = err instanceof Error ? err.message : String(err);
    // Log only a closed category: the provider's error text can quote the
    // conversation being titled, including workflow assistant content.
    agentSessionHostPort().logging.error(
      '[generateChatSummary] failed:',
      agentSessionHostPort().classifyChatTurnFailure({
        provider: summaryHarness === 'codex' ? 'codex' : 'claude',
        error: reason,
      })?.category ?? 'other',
    );
    return {
      text:
        options?.purpose === 'chat-title'
          ? chatTitleFallback(userMessage)
          : userMessage.slice(0, 100),
      usage: readHelperUsage(err) ?? {},
      // Every thrown error is retryable, including permanent ones; the
      // scheduler's bounded attempt count is what caps repeated spend.
      fallback: { reason, retryable: true },
    };
  }
}

export async function generateArchiveSummary(
  conversationText: string,
  options?: {
    cwd?: string;
    workspaceId?: string;
    observabilityTaskKey?: string;
  },
): Promise<SummaryResult> {
  if (!conversationText.trim()) {
    return { text: 'No conversation to summarize.', usage: {} };
  }

  const effectiveCwd = options?.cwd ?? process.cwd();
  const prompt = `Summarize the following conversation. The summary should be a well-structured Markdown document including:
- A title that captures the main topic
- Key topics discussed
- Important decisions or conclusions reached
- Any code snippets, commands, or configurations that were important

Return ONLY the Markdown content, no wrapping code fences.

---

${conversationText}`;
  const systemPrompt =
    'You are summarizing a chat conversation for archival purposes. Create a detailed, well-structured Markdown summary. Be thorough but concise. Include all important technical details, decisions, and outcomes.';
  const archiveModel = 'haiku';

  // Refuse before any provider work so no conversation text reaches a blocked
  // model. The archive still gets written, with an explicit refusal in place of
  // the generated summary.
  const policyOwner = await resolveHelperWorkOwner({
    ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
  if (await isModelBlockedByStoredPolicy(archiveModel, policyOwner)) {
    recordSummaryPolicyRefusal(options?.observabilityTaskKey);
    return { text: SUMMARY_MODEL_POLICY_REFUSAL, usage: {} };
  }

  let disposeInvocation: (() => void) | undefined;
  return await runHelperThroughWorker({
    kind: 'chat_archive_summary',
    model: archiveModel,
    scope: { workspaceId: options?.workspaceId },
    origin: 'system',
    workOwner: policyOwner,
    launch: async () => {
      try {
        const invocation = await resolveHelperInvocation(
          archiveModel,
          undefined,
          {
            ...(options?.workspaceId !== undefined
              ? { workspaceId: options.workspaceId }
              : {}),
          },
        );
        disposeInvocation = invocation.dispose;
        if (options?.observabilityTaskKey) {
          markObservedHelperTaskAiCreditsRouted(
            options.observabilityTaskKey,
            invocation.aiCreditsRouted,
            invocation.accountProxyRouted === true,
          );
        }
        seedHelperTranscript(options?.observabilityTaskKey, {
          provider: 'claude',
          originalText: conversationText,
          submittedText: prompt,
          systemPrompt,
        });
        if (
          await shouldUseBackgroundTextWorker(archiveModel, undefined, {
            projectId: options?.workspaceId,
            claudeEnvOverride: invocation.envOverride,
          })
        ) {
          const result = await runBackgroundTextWorker({
            kind: 'archive_summary',
            label: 'Archive Summary',
            cwd: effectiveCwd,
            model: invocation.sdkModel ?? archiveModel,
            prompt,
            systemPrompt,
            workspaceId: options?.workspaceId,
            claudeEnvOverride: invocation.envOverride,
            waitForQuotaRecovery: invocation.waitForQuotaRecovery,
            maxTurns: 1,
            provider: invocation.providerType,
            observabilityTaskKey: options?.observabilityTaskKey,
          });
          return {
            text: result.text || 'No summary available.',
            usage: result.usage,
          };
        }
        const effectiveModel = invocation.sdkModel ?? archiveModel;
        const localMemoryEnabled = await readLocalMemoryEnabledPreference();
        let resumeSessionId: string | undefined;
        updateHelperRetryMetadata(options?.observabilityTaskKey, {
          attempt: 1,
        });
        const result = await runWithTransientAgentRetry({
          waitForQuotaRecovery: invocation.waitForQuotaRecovery,
          provider: invocation.providerType,
          model: effectiveModel,
          runAttempt: async (captureEvent) => {
            const displaced = await admitDisplacedClaudeTextLaunch({
              harness: getExecutionHarnessForModel(archiveModel),
              cwd: effectiveCwd,
              ...(options?.workspaceId !== undefined
                ? { workspaceId: options.workspaceId }
                : {}),
              ...(invocation.envOverride
                ? { envOverride: invocation.envOverride }
                : {}),
              ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
            });
            try {
              const claudeModAdmission = displaced
                ? displaced.claudeModAdmission
                : await agentSessionHostPort().helperExecution.resolveClaudeModAdmissionLaunch(
                    {
                      cwd: effectiveCwd,
                      environment: resolveAgentEnvironment(
                        options?.workspaceId,
                      ),
                      ...(invocation.envOverride?.CLAUDE_CONFIG_DIR !==
                      undefined
                        ? {
                            claudeConfigDir:
                              invocation.envOverride.CLAUDE_CONFIG_DIR,
                          }
                        : {}),
                    },
                  );
              const nativeMemoryOptions =
                claudeNativeMemoryOptions(localMemoryEnabled);
              const admissionSettings = claudeModAdmission?.settings
                ? mergeClaudeModAdmissionSettings(
                    nativeMemoryOptions.settings ?? {},
                    claudeModAdmission.settings,
                  )
                : undefined;
              return await runObservedClaudeQuery(
                options?.observabilityTaskKey,
                invocation.providerType,
                resumeSessionId,
                () =>
                  claudeQuery({
                    prompt: resumeSessionId
                      ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
                      : prompt,
                    options: {
                      model: effectiveModel,
                      maxTurns: 1,
                      cwd: effectiveCwd,
                      pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
                      useOffMainSpawn: true,
                      env: displaced
                        ? {
                            ...displaced.env,
                            ...CLAUDE_SESSION_TITLE_OPT_OUT_ENV,
                          }
                        : buildSummaryHelperEnv(
                            getEnhancedEnv({
                              environment: resolveAgentEnvironment(
                                options?.workspaceId,
                              ),
                            }),
                            invocation.envOverride,
                          ),
                      sandbox: {
                        ripgrep: {
                          command: getBundledRgBinaryPath(),
                        },
                      },
                      systemPrompt,
                      // CAN-9909: a displaced archive summary runs as the
                      // worker ran text helpers: no tools, settings sources or
                      // MCP servers (strict), no hooks, ScheduleWakeup denied,
                      // and the managed settings guard.
                      ...(displaced ? displacedTextOnlyQueryOptions() : {}),
                      // Native-memory suppression while local memory is enabled
                      // (CAN-1969).
                      ...nativeMemoryOptions,
                      ...(admissionSettings
                        ? { settings: admissionSettings }
                        : {}),
                      ...(claudeModAdmission &&
                      claudeModAdmission.plugins.length > 0
                        ? { plugins: [...claudeModAdmission.plugins] }
                        : {}),
                      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
                    },
                  }),
                captureEvent,
                (sessionId) => {
                  resumeSessionId = sessionId;
                },
              );
            } finally {
              displaced?.dispose();
            }
          },
          onRetry: (notice) =>
            updateHelperRetryMetadata(options?.observabilityTaskKey, {
              attempt: notice.nextAttempt,
            }),
        });

        return {
          text: result.text || 'No summary available.',
          usage: result.usage,
        };
      } catch (error) {
        if (isHelperNoBillingSourceError(error)) {
          // Not started (CAN-7062): record the skip, like the policy refusal
          // above, instead of a provider failure.
          recordHelperNoBillingSourceSkip(options?.observabilityTaskKey, error);
          return { text: error.message, usage: {} };
        }
        return {
          text: 'Summary generation failed.',
          usage: readHelperUsage(error) ?? {},
        };
      } finally {
        disposeInvocation?.();
      }
    },
    usageOf: (r) => r.usage,
  });
}

export async function generateHandoffSummary(
  conversationText: string,
  options?: {
    model?: string;
    thinkingLevel?: ThinkingLevel;
    modelConfig?: AgentModelConfig;
    cwd?: string;
    workspaceId?: string;
    /** Owner inherited from the source chat; explicit absence is immutable. */
    workOwner?: WorkOwner | null;
    observabilityTaskKey?: string;
  },
): Promise<SummaryResult> {
  if (!conversationText.trim()) {
    throw new Error('No conversation to summarize.');
  }

  const selectedModel = options?.model ?? DEFAULT_HANDOFF_SUMMARY_MODEL;
  const modelProblem = findHandoffModelProblem(selectedModel);
  if (modelProblem) {
    throw new HandoffModelUnavailableError(selectedModel, modelProblem);
  }
  const selectedThinking = options?.thinkingLevel ?? 'off';
  const effectiveCwd = options?.cwd ?? process.cwd();
  const prompt = `Create a handoff summary for the following conversation.

Return ONLY the summary text, with no wrapping code fences.

---

${conversationText}`;
  // No non-AI handoff summary exists, and this helper already signals failure by
  // throwing (its callers surface the message), so refuse the same way.
  const policyOwner = await resolveHelperWorkOwner({
    ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
    ...(options && Object.prototype.hasOwnProperty.call(options, 'workOwner')
      ? { workOwner: options.workOwner }
      : {}),
  });
  if (await isModelBlockedByStoredPolicy(selectedModel, policyOwner)) {
    recordSummaryPolicyRefusal(options?.observabilityTaskKey);
    throw new Error(SUMMARY_MODEL_POLICY_REFUSAL);
  }
  const selectedLocal = getModelSource(selectedModel) === 'ollama';
  if (selectedLocal) {
    const admission = await agentSessionHostPort().checkModelGatewayRoute(
      selectedModel,
      policyOwner,
    );
    if (!admission.ok)
      throw new Error(
        `${admission.message} Choose an allowed conversation handoff model in Settings.`,
      );
  }
  let invocation: HelperInvocation;
  try {
    invocation = await resolveHelperInvocation(selectedModel, undefined, {
      ...(options?.workspaceId !== undefined
        ? { workspaceId: options.workspaceId }
        : {}),
      workOwner: policyOwner,
      ...(selectedLocal ? { preserveModelSelection: true } : {}),
    });
  } catch (error) {
    // Not started (CAN-7062): record the skip as `cancelled`, like the policy
    // refusal above records its refusal, and throw the readable message.
    if (isHelperNoBillingSourceError(error)) {
      recordHelperNoBillingSourceSkip(options?.observabilityTaskKey, error);
    }
    if (selectedLocal && isOllamaServerUnavailableError(error)) {
      throw new HandoffModelUnavailableError(
        selectedModel,
        'local-unavailable',
      );
    }
    throw error;
  }
  try {
    return await runHelperThroughWorker({
      kind: 'chat_handoff_summary',
      model: selectedModel,
      scope: { workspaceId: options?.workspaceId },
      origin: 'client',
      workOwner: policyOwner,
      launch: async () => {
        if (selectedLocal && invocation.source !== 'ollama') {
          throw new HandoffModelUnavailableError(
            selectedModel,
            'local-unavailable',
          );
        }
        if (options?.observabilityTaskKey) {
          getObservabilityIngest().updateObservedTask(
            options.observabilityTaskKey,
            {
              model:
                invocation.resolvedModel ??
                invocation.sdkModel ??
                selectedModel,
              provider: invocation.providerType,
              modelSource: invocation.source,
              executionHarness: invocation.harness,
              serviceTier:
                invocation.harness === 'codex'
                  ? codexServiceTierForModelConfig(options.modelConfig)
                  : undefined,
            },
          );
        }
        const resolvedModel = invocation.resolvedModel ?? selectedModel;
        const thinkingLevel = clampThinkingLevelForModel(
          selectedThinking,
          resolvedModel,
          invocation.providerType,
          invocation.aiCreditsRouted,
        );
        if (invocation.harness === 'codex') {
          const result = await runCodexHelperText(invocation, {
            model: selectedModel,
            cwd: effectiveCwd,
            thinkingLevel,
            permissionMode: 'report-only',
            reasoningContext: {
              model: resolvedModel,
              aiCreditsRouted: invocation.aiCreditsRouted,
            },
            workspaceId: options?.workspaceId,
            observabilityTaskKey: options?.observabilityTaskKey,
            modelConfig: options?.modelConfig,
            originalText: conversationText,
            submittedPrompt: prompt,
            systemPrompt: HANDOFF_SUMMARY_SYSTEM_PROMPT,
          });
          const text = result.text.trim();
          if (!text)
            throw new StructuredHelperQueryError(
              'Summary generation returned no content.',
              result.usage,
            );
          return { text, usage: result.usage };
        }
        if (options?.observabilityTaskKey) {
          markObservedHelperTaskAiCreditsRouted(
            options.observabilityTaskKey,
            invocation.aiCreditsRouted,
            invocation.accountProxyRouted === true,
          );
        }
        seedHelperTranscript(options?.observabilityTaskKey, {
          provider: invocation.providerType,
          originalText: conversationText,
          submittedText: prompt,
          systemPrompt: HANDOFF_SUMMARY_SYSTEM_PROMPT,
        });
        if (
          await shouldUseBackgroundTextWorker(
            selectedModel,
            invocation.harness,
            {
              projectId: options?.workspaceId,
              claudeEnvOverride: invocation.envOverride,
            },
          )
        ) {
          const result = await runBackgroundTextWorker({
            kind: 'handoff_summary',
            label: 'Handoff Summary',
            cwd: effectiveCwd,
            model: invocation.sdkModel ?? selectedModel,
            prompt,
            systemPrompt: HANDOFF_SUMMARY_SYSTEM_PROMPT,
            workspaceId: options?.workspaceId,
            claudeEnvOverride: invocation.envOverride,
            waitForQuotaRecovery: invocation.waitForQuotaRecovery,
            thinkingLevel,
            maxTurns: 1,
            provider: invocation.providerType,
            observabilityTaskKey: options?.observabilityTaskKey,
          });
          const summary = result.text.trim();
          if (!summary) {
            throw new StructuredHelperQueryError(
              'Summary generation returned no content.',
              result.usage,
            );
          }
          return { text: summary, usage: result.usage };
        }
        const effectiveModel = invocation.sdkModel ?? selectedModel;
        const thinkingOptions = buildClaudeThinkingOptions(thinkingLevel);
        const localMemoryEnabled = await readLocalMemoryEnabledPreference();
        let resumeSessionId: string | undefined;
        updateHelperRetryMetadata(options?.observabilityTaskKey, {
          attempt: 1,
        });
        const result = await runWithTransientAgentRetry({
          waitForQuotaRecovery: invocation.waitForQuotaRecovery,
          provider: invocation.providerType,
          model: effectiveModel,
          runAttempt: async (captureEvent) => {
            const nativeMemory = claudeNativeMemoryOptions(
              localMemoryEnabled,
              thinkingOptions.settings,
            );
            const displaced = await admitDisplacedClaudeTextLaunch({
              harness: invocation.harness,
              cwd: effectiveCwd,
              ...(options?.workspaceId !== undefined
                ? { workspaceId: options.workspaceId }
                : {}),
              ...(invocation.envOverride
                ? { envOverride: invocation.envOverride }
                : {}),
              ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
            });
            try {
              return await runObservedClaudeQuery(
                options?.observabilityTaskKey,
                invocation.providerType,
                resumeSessionId,
                () =>
                  claudeQuery({
                    prompt: resumeSessionId
                      ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
                      : prompt,
                    options: {
                      model: effectiveModel,
                      maxTurns: 1,
                      cwd: effectiveCwd,
                      pathToClaudeCodeExecutable: getBundledClaudeBinaryPath(),
                      useOffMainSpawn: true,
                      env: buildSummaryHelperEnv(
                        getEnhancedEnv({
                          environment: resolveAgentEnvironment(
                            options?.workspaceId,
                          ),
                        }),
                        invocation.envOverride,
                      ),
                      sandbox: {
                        ripgrep: {
                          command: getBundledRgBinaryPath(),
                        },
                      },
                      settingSources: [],
                      tools: [],
                      allowedTools: [],
                      mcpServers: {},
                      extraArgs: {
                        'strict-mcp-config': null,
                        ...(thinkingOptions.extraArgs ?? {}),
                      },
                      thinking: thinkingOptions.thinking,
                      ...(thinkingOptions.effort
                        ? { effort: thinkingOptions.effort }
                        : {}),
                      systemPrompt: HANDOFF_SUMMARY_SYSTEM_PROMPT,
                      // Native-memory suppression while local memory is enabled
                      // (CAN-1969).
                      ...nativeMemory,
                      // CAN-9909: a displaced worker's handoff runs on the gate's
                      // launch (the worker's routing), never the agent env.
                      ...(displaced
                        ? displacedClaudeTextQueryOptions(
                            displaced,
                            nativeMemory,
                          )
                        : {}),
                      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
                    },
                  }),
                captureEvent,
                (sessionId) => {
                  resumeSessionId = sessionId;
                },
              );
            } finally {
              displaced?.dispose();
            }
          },
          onRetry: (notice) =>
            updateHelperRetryMetadata(options?.observabilityTaskKey, {
              attempt: notice.nextAttempt,
            }),
        });
        const summary = result.text.trim();
        if (!summary) {
          throw new StructuredHelperQueryError(
            'Summary generation returned no content.',
            result.usage,
          );
        }

        return { text: summary, usage: result.usage };
      },
      usageOf: (r) => r.usage,
    });
  } finally {
    invocation.dispose?.();
  }
}
