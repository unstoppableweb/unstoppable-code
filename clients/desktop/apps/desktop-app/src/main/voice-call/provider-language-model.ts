import { randomUUID } from 'node:crypto';
import { app } from 'electron';
import {
  getExecutionHarnessForModel,
  getModelSource,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { readHelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import { findHandoffModelProblem } from '../agents/handoff-summary-model';
import { isHelperNoBillingSourceError } from '../agents/helper-no-billing-source';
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
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import {
  readLocalMemoryEnabledPreference,
  readPreferencesFile,
} from '../lib/preferences-store';
import { allowsAutomaticCall } from '../local-only/policy';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
} from '../ollama/helper-invocation';
import {
  VoiceReplyModelUnavailableError,
  type ChatTurn,
  type VoiceLanguageModel,
} from './conversation';
import { SUMMARY_SYSTEM_PROMPT, voiceSystemPrompt } from './voice-prompt';

/**
 * The model a call's replies come from: the person's small-tasks model
 * (Settings, Models), the one chat titles and other quick helpers already
 * use. It runs through Canopy's normal helper routing: the provider's own
 * sign-in, AI Credits or the person's AI gateway, with their billing and
 * policy. Only text reaches it; call audio never leaves this computer.
 * Nothing substitutes another model or provider: when the chosen model
 * cannot run, the call is unavailable.
 */
export interface ReplyModelChoice {
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly modelConfig: AgentModelConfig | undefined;
  /** An Ollama model: replies stay on this computer too. */
  readonly onComputer: boolean;
}

/**
 * The configured reply model, or null when it cannot answer calls now.
 * `voice-mode` reads voice mode's voice agent model (CAN-8468), which
 * follows the small tasks model until the person picks another.
 */
export async function resolveReplyModel(
  purpose: 'phone-call' | 'voice-mode' = 'phone-call',
): Promise<ReplyModelChoice | null> {
  const preferences = await readPreferencesFile();
  const model =
    purpose === 'voice-mode'
      ? (preferences.voiceAgentModel ?? preferences.summaryModel)
      : preferences.summaryModel;
  if (findHandoffModelProblem(model) !== undefined) return null;
  const harness = getExecutionHarnessForModel(model);
  if (harness !== 'claude' && harness !== 'codex') return null;
  // A local-only build never reaches an unconnected Codex on its own; other
  // helpers switch models there, which a call never does.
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
 * The owner of a voice mode run: the one the chat's own turns captured for
 * its session, else the owner of that chat's project and worktree now.
 */
async function chatWorkOwner(scope: {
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

interface ReplyResult {
  say: string;
  handoffTask: string;
}

const REPLY_SCHEMA: Record<string, JsonValue> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    say: {
      type: 'string',
      description: 'What to say to the person: one to three short sentences.',
    },
    handoffTask: {
      type: 'string',
      description:
        'A self-contained task for the Orchestrator when the person asked for real work; otherwise an empty string.',
    },
  },
  required: ['say', 'handoffTask'],
};

const SUMMARY_SCHEMA: Record<string, JsonValue> = {
  type: 'object',
  additionalProperties: false,
  properties: { say: { type: 'string' } },
  required: ['say'],
};

function isReplyResult(value: unknown): value is ReplyResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'say' in value &&
    typeof value.say === 'string' &&
    'handoffTask' in value &&
    typeof value.handoffTask === 'string'
  );
}

function isSummaryResult(value: unknown): value is { say: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'say' in value &&
    typeof value.say === 'string'
  );
}

/** The recent conversation as one prompt (the helper keeps no session). */
export function conversationPrompt(turns: readonly ChatTurn[]): string {
  const lines = turns.map(
    (turn) => `${turn.role === 'user' ? 'Person' : 'You'}: ${turn.content}`,
  );
  return [
    'The conversation so far, oldest first:',
    ...lines,
    '',
    "Reply to the person's last message.",
  ].join('\n');
}

export const VOICE_REPLY_SYSTEM_PROMPT = [
  voiceSystemPrompt(),
  'Answer with JSON: put what you say in "say". When the person asks for real work or for something to look up, put a clear, self-contained task for the Orchestrator in "handoffTask" and say nothing about doing it yourself; otherwise leave "handoffTask" empty.',
].join('\n');

/**
 * One structured helper run of the reply model, through normal helper
 * routing with the person's billing, policy and audit. Voice mode's voice
 * agent runs here too (CAN-8468).
 */
export async function runReplyModel<T>(
  choice: ReplyModelChoice,
  request: {
    /**
     * Voice mode: the chat the run serves, whose project is the work owner.
     * Phone calls (the Orchestrator's, Personal) leave it out.
     */
    readonly scope?: {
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
    const owner = request.scope
      ? await chatWorkOwner(request.scope)
      : await resolveHelperWorkOwner({});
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
        scope: request.scope ?? {},
        origin: 'client',
        workOwner: owner,
        signal: request.signal,
        launch: async () => {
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
                });
          if (!outcome.value)
            throw new Error('The voice call model returned no reply.');
          return { value: outcome.value, usage: outcome.usage };
        },
        usageOf: (r) => r.usage,
      });
      finalizeObservedHelperTask(taskKey, 'success', undefined, result.usage);
      return result.value;
    } finally {
      request.signal.removeEventListener('abort', abort);
    }
  } catch (error) {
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
  }
}

/** Replies from the configured reply model through normal helper routing. */
export function createProviderLanguageModel(
  choice: ReplyModelChoice,
): VoiceLanguageModel {
  return {
    async *generate(turns, signal) {
      const reply = await runReplyModel(choice, {
        label: 'Voice call reply',
        systemPrompt: VOICE_REPLY_SYSTEM_PROMPT,
        userMessage: conversationPrompt(turns),
        schema: REPLY_SCHEMA,
        isResult: isReplyResult,
        signal,
      });
      if (signal.aborted) return;
      const task = reply.handoffTask.trim();
      yield task ? `HANDOFF: ${task}` : reply.say;
    },
    async summarize(text, signal) {
      const summary = await runReplyModel(choice, {
        label: 'Voice call summary',
        systemPrompt: SUMMARY_SYSTEM_PROMPT,
        userMessage: text.slice(0, 8_000),
        schema: SUMMARY_SCHEMA,
        isResult: isSummaryResult,
        signal,
      });
      return summary.say;
    },
  };
}
