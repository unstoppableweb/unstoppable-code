import { randomUUID } from 'node:crypto';
import { app } from 'electron';
import {
  getExecutionHarnessForModel,
  getModelSource,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import type { TransientAgentRetryNotice } from '@canopy/execution-engine/agent-failures';
import { readHelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import { findHandoffModelProblem } from '@canopy/desktop-shared/node/agent/handoff-summary-model';
import { isHelperNoBillingSourceError } from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import { peekProviderNativeAuthAvailability } from '../auth/provider-auth-state';
import { runHelperThroughWorker } from '../helper-runs/helper-runs';
import {
  resolveInvocationWorkOwner,
  resolveSessionWorkOwner,
} from '../agents/work-owner';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  codexStructuredHelperRunner,
  runDesktopClaudeStructuredHelperQuery,
} from '../integration/structured-helper-dispatch';
import {
  finalizeObservedHelperTask,
  markObservedHelperTaskAiCreditsRouted,
  startObservedHelperTask,
} from '../lib/helper-observed-task';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from '../lib/preferences-store';
import { allowsAutomaticCall } from '../local-only/policy';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import { VoiceReplyModelUnavailableError } from './conversation';

/**
 * The voice agent model (CAN-8468): the Voice tab's choice, which follows
 * the person's small-tasks model (Settings, Models) until they pick
 * another. Voice mode and phone calls share it (CAN-8781). It runs through
 * normal helper routing: the provider's own sign-in, AI Credits or the
 * person's AI gateway, with their billing and policy. Only text reaches it;
 * call audio never leaves this computer. Nothing substitutes another model
 * or provider: when the chosen model cannot run, voice is unavailable.
 */
export interface ReplyModelChoice {
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly modelConfig: AgentModelConfig | undefined;
  /** An Ollama model: replies stay on this computer too. */
  readonly onComputer: boolean;
}

/** The voice agent model, or null when it cannot answer now. */
export async function resolveReplyModel(): Promise<ReplyModelChoice | null> {
  const preferences = await readPreferencesFile();
  const model = preferences.voiceAgentModel ?? preferences.summaryModel;
  if (findHandoffModelProblem(model) !== undefined) return null;
  const harness = getExecutionHarnessForModel(model);
  if (harness !== 'claude' && harness !== 'codex') return null;
  // A local-only build never reaches an unconnected Codex on its own; other
  // helpers switch models there, which voice never does.
  if (
    harness === 'codex' &&
    !allowsAutomaticCall('helpers.unconnected-codex') &&
    peekProviderNativeAuthAvailability().codex !== true
  )
    return null;
  // The small tasks model's thinking level is set for that model; another
  // voice agent model thinks briefly, since a spoken reply has to be quick.
  const thinkingLevel =
    model === preferences.summaryModel
      ? preferences.summaryThinkingLevel
      : 'low';
  return {
    model,
    thinkingLevel,
    modelConfig: resolveProviderModelConfig(
      harness,
      { thinkingLevel },
      preferences.providerModelConfigDefaults,
    ),
    onComputer: getModelSource(model) === 'ollama',
  };
}

/**
 * The owner of a voice agent run, and the payer of the paid cloud voice's
 * phrases for the chat: the one the chat's own turns captured for its
 * session, else the owner of that chat's project and worktree now.
 */
export async function chatWorkOwner(scope: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<WorkOwner | undefined> {
  return (
    (await resolveSessionWorkOwner({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    })) ??
    (await resolveInvocationWorkOwner({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    }))
  );
}

/** A run this slow, or one that didn't succeed, is logged with its timings. */
const SLOW_REPLY_RUN_MS = 8_000;

/**
 * One structured helper run of the voice agent model, through normal helper
 * routing with the person's billing, policy and audit. A slow or failed run
 * logs where its time went (never its text), so a stall can be traced.
 */
export async function runReplyModel<T>(
  choice: ReplyModelChoice,
  request: {
    /** The chat the run serves, whose project is the work owner. */
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    };
    readonly label: string;
    readonly systemPrompt: string;
    readonly userMessage: string;
    readonly schema: Record<string, JsonValue>;
    readonly isResult: (value: unknown) => value is T;
    readonly signal: AbortSignal;
  },
): Promise<T> {
  const taskKey = `helper:voice-call:${randomUUID()}`;
  const startedAt = Date.now();
  let invocationResolvedAt: number | undefined;
  let launchedAt: number | undefined;
  const retries: string[] = [];
  let outcome: 'success' | 'failure' | 'cancelled' = 'failure';
  let failure: string | undefined;
  startObservedHelperTask({
    taskKey,
    // Shown in the audit trail and cost views as "Voice call reply".
    eventType: 'chat_summary',
    label: request.label,
    model: choice.model,
    modelConfig: choice.modelConfig,
  });
  let dispose: (() => void) | undefined;
  try {
    const owner = await chatWorkOwner(request.scope);
    if (await isModelBlockedByStoredPolicy(choice.model, owner))
      throw new VoiceReplyModelUnavailableError(
        "Your organization's model policy doesn't allow the model voice uses.",
      );
    const invocation = await resolveHelperInvocation(choice.model, undefined, {
      workOwner: owner,
      // The chosen model and route, or nothing: never another model.
      preserveModelSelection: true,
      signal: request.signal,
    });
    dispose = invocation.dispose;
    invocationResolvedAt = Date.now();
    markObservedHelperTaskAiCreditsRouted(
      taskKey,
      invocation.aiCreditsRouted,
      invocation.accountProxyRouted === true,
    );
    const abortController = new AbortController();
    const abort = (): void => abortController.abort();
    request.signal.addEventListener('abort', abort, { once: true });
    try {
      const result = await runHelperThroughWorker({
        kind: 'chat_summary',
        model: choice.model,
        scope: request.scope,
        origin: 'client',
        workOwner: owner,
        signal: request.signal,
        launch: async () => {
          launchedAt = Date.now();
          const onTransientRetry = (
            notice: TransientAgentRetryNotice,
          ): void => {
            retries.push(`${notice.classification.kind}:${notice.delayMs}ms`);
          };
          if (choice.onComputer && invocation.source !== 'ollama')
            throw new Error('The voice call model is not on this computer.');
          const localMemoryEnabled = await readLocalMemoryEnabledPreference();
          const outcome =
            invocation.harness === 'codex'
              ? await codexStructuredHelperRunner.run({
                  repoPath: app.getPath('userData'),
                  model: invocation.sdkModel ?? choice.model,
                  systemPrompt: request.systemPrompt,
                  userMessage: request.userMessage,
                  combinedPrompt: request.userMessage,
                  schema: request.schema,
                  thinkingLevel: choice.thinkingLevel,
                  modelConfig: choice.modelConfig,
                  localMemoryEnabled,
                  permissionMode: 'report-only',
                  isResult: request.isResult,
                  codexConfigOverride: invocation.codexConfig,
                  waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                  abortController,
                  onTransientRetry,
                })
              : await runDesktopClaudeStructuredHelperQuery({
                  spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
                  repoPath: app.getPath('userData'),
                  model: invocation.sdkModel ?? choice.model,
                  provider:
                    invocation.providerType === 'ollama' ? 'ollama' : 'claude',
                  maxTurns: 1,
                  tools: [],
                  systemPrompt: request.systemPrompt,
                  userMessage: request.userMessage,
                  thinkingLevel: choice.thinkingLevel,
                  localMemoryEnabled,
                  schema: request.schema,
                  isResult: request.isResult,
                  claudeEnvOverride: invocation.envOverride,
                  waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                  abortController,
                  onTransientRetry,
                });
          if (!outcome.value)
            throw new Error('The voice call model returned no reply.');
          return { value: outcome.value, usage: outcome.usage };
        },
        usageOf: (r) => r.usage,
      });
      finalizeObservedHelperTask(taskKey, 'success', undefined, result.usage);
      outcome = 'success';
      return result.value;
    } finally {
      request.signal.removeEventListener('abort', abort);
    }
  } catch (error) {
    outcome = request.signal.aborted ? 'cancelled' : 'failure';
    failure = error instanceof Error ? error.name : 'unknown';
    finalizeObservedHelperTask(
      taskKey,
      request.signal.aborted ? 'cancelled' : 'failure',
      error instanceof Error ? error.message : String(error),
      readHelperUsage(error),
    );
    // Signed out with no other billing source: every reply would fail.
    throw isHelperNoBillingSourceError(error)
      ? new VoiceReplyModelUnavailableError(error.message)
      : error;
  } finally {
    dispose?.();
    const finishedAt = Date.now();
    // Every run logs where its time went: a voice turn waits on it.
    const slow =
      outcome !== 'success' || finishedAt - startedAt >= SLOW_REPLY_RUN_MS;
    (slow ? logMainProcessWarn : logMainProcessInfo)(
      slow
        ? 'Voice agent model run was slow or did not finish'
        : 'Voice agent model run',
      {
        label: request.label,
        model: choice.model,
        outcome,
        ...(failure === undefined ? {} : { failure }),
        durationMs: finishedAt - startedAt,
        // Routing, billing and policy checks before the model was launched.
        setupMs:
          invocationResolvedAt === undefined
            ? null
            : invocationResolvedAt - startedAt,
        // From launch (worker admission, session start and the turn) to the end.
        runMs: launchedAt === undefined ? null : finishedAt - launchedAt,
        retries,
      },
    );
  }
}
