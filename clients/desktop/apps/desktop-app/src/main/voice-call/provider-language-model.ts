import { randomUUID } from 'node:crypto';
import { app } from 'electron';
import {
  clampThinkingLevelForModel,
  getExecutionHarnessForModel,
  getModelSource,
  getProviderForModel,
  resolveProviderModelConfig,
  type AgentModelConfig,
  type AgentProviderType,
  type AiCreditsRoutingState,
  type ThinkingLevel,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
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
  markObservedHelperTaskModel,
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
 * call audio never leaves this computer. Like other helpers, a cloud model
 * with no way to pay runs on the person's own AI gateway instead (the same
 * model there, else the closest), and an organization that enforces its
 * gateway substitutes one of its models, so a signed-out provider doesn't
 * leave voice unable to answer. A model the organization's model policy
 * blocks is refused, never replaced. An Ollama model keeps replies on this
 * computer, so it is never substituted.
 */
export interface ReplyModelChoice {
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly modelConfig: AgentModelConfig | undefined;
  /** The person's saved settings per harness, to rebuild the chosen model's
   * settings at a clamped thinking level. */
  readonly modelConfigDefaults:
    | Partial<Record<AgentProviderType, AgentModelConfig>>
    | undefined;
  /** An Ollama model: replies stay on this computer too. */
  readonly onComputer: boolean;
}

/**
 * A local-only build never reaches an unconnected Codex on its own, so voice
 * is unavailable there rather than launching it, for the chosen model or a
 * gateway's substitute alike.
 */
function unconnectedCodexBlocked(): boolean {
  return (
    !allowsAutomaticCall('helpers.unconnected-codex') &&
    peekProviderNativeAuthAvailability().codex !== true
  );
}

/** The voice agent model, or null when it cannot answer now. */
export async function resolveReplyModel(): Promise<ReplyModelChoice | null> {
  const preferences = await readPreferencesFile();
  const model = preferences.voiceAgentModel ?? preferences.summaryModel;
  if (findHandoffModelProblem(model) !== undefined) return null;
  const harness = getExecutionHarnessForModel(model);
  if (harness !== 'claude' && harness !== 'codex') return null;
  if (harness === 'codex' && unconnectedCodexBlocked()) return null;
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
    modelConfigDefaults: preferences.providerModelConfigDefaults,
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

/**
 * The chat's own AI Credits choice, which its voice replies follow. It
 * applies only where the reply would otherwise be refused: the voice model's
 * provider is signed out, AI Credits routing is off (CAN-7062), and the
 * work's owner has no AI gateway that can take it. A provider that can pay,
 * or a gateway, is never passed over for credits. Only a lasting choice
 * counts, not a chat's temporary quota fallback for its own provider, and
 * its model is dropped so credits route the voice model. Bot chats and a chat
 * whose settings can't be read have no choice.
 */
async function chatAiCreditsRouting(
  model: string,
  owner: WorkOwner | undefined,
  scope: ChatScope,
): Promise<{
  readonly routing: AiCreditsRoutingState | undefined;
  /** Whether the chat's choice was read, so a retry needn't read it again. */
  readonly read: boolean;
}> {
  const none = { routing: undefined, read: false };
  const provider = getProviderForModel(model);
  if (provider === undefined || isBotProjectId(scope.workspaceId)) return none;
  // Loaded on first use: it reaches the session manager.
  const refusal = await import('../agents/no-billing-source-refusal');
  if (
    !refusal.isNoBillingSourceRefusalCached(
      { model, projectId: scope.workspaceId },
      provider,
    )
  )
    return none;
  // The owner's own AI gateway goes first. This is the same swap routing
  // makes, so when it keeps the model, routing won't find a gateway either.
  const gatewayModel = await refusal.resolveHelperModelForPersonalGateway(
    model,
    owner,
    scope.workspaceId,
  );
  if (gatewayModel !== model) return none;
  return { routing: await chatCreditsChoice(scope), read: true };
}

/** The chat's lasting AI Credits choice, without the chat's own model. */
async function chatCreditsChoice(
  scope: ChatScope,
): Promise<AiCreditsRoutingState | undefined> {
  if (isBotProjectId(scope.workspaceId)) return undefined;
  // Loaded on first use: the chat service is large.
  const chatService = await import('../services/chat-service');
  let routing: AiCreditsRoutingState | undefined;
  try {
    ({ aiCreditsRouting: routing } =
      await chatService.buildExistingTabDispatchOptions(
        scope.workspaceId,
        scope.worktreeId,
        scope.chatId,
      ));
  } catch (error) {
    // No choice either way; a chat that is gone isn't worth a log line.
    if (!(error instanceof chatService.ExistingTabDispatchTargetNotFoundError))
      logMainProcessInfo("Voice reply didn't read the chat's billing choice", {
        failure: error instanceof Error ? error.name : 'unknown',
      });
    return undefined;
  }
  if (routing?.active !== true || routing.scope !== 'persistent')
    return undefined;
  return {
    active: true,
    scope: 'persistent',
    activatedAt: routing.activatedAt,
  };
}

interface ChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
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
  let ranModel = choice.model;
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
    const refuseIfBlocked = async (model: string): Promise<void> => {
      if (await isModelBlockedByStoredPolicy(model, owner))
        throw new VoiceReplyModelUnavailableError(
          "Your organization's model policy doesn't allow the model voice uses.",
        );
    };
    // Model policy is a compliance boundary: a chosen model it blocks is
    // refused, never replaced by another, and before routing starts.
    await refuseIfBlocked(choice.model);
    // The chat's Environment credentials, read by routing and by the spawn
    // alike, as the chat's own turns read them.
    const workspace = isBotProjectId(request.scope.workspaceId)
      ? {}
      : { workspaceId: request.scope.workspaceId };
    const invoke = (
      routing: AiCreditsRoutingState | undefined,
    ): ReturnType<typeof resolveHelperInvocation> =>
      resolveHelperInvocation(choice.model, routing, {
        workOwner: owner,
        ...workspace,
        // A cloud model that can't be paid for moves to the person's AI
        // gateway, as other helpers do; an Ollama model stays on this
        // computer.
        preserveModelSelection: choice.onComputer,
        signal: request.signal,
      });
    // An Ollama model never routes, so its chat's billing choice is moot.
    const { routing, read } = choice.onComputer
      ? { routing: undefined, read: false }
      : await chatAiCreditsRouting(choice.model, owner, request.scope);
    let invocation: Awaited<ReturnType<typeof resolveHelperInvocation>>;
    try {
      invocation = await invoke(routing);
    } catch (error) {
      // The refusal wasn't foreseen: just after launch the sign-in cache is
      // cold, and while any organization enforces its gateway the cached
      // check can't tell whose work this is. The refusal itself proves no
      // sign-in or gateway can pay, so the chat's choice applies.
      const retryRouting =
        isHelperNoBillingSourceError(error) && !read && !choice.onComputer
          ? await chatCreditsChoice(request.scope)
          : undefined;
      if (retryRouting === undefined) throw error;
      invocation = await invoke(retryRouting);
    }
    dispose = invocation.dispose;
    invocationResolvedAt = Date.now();
    // The model that runs, which a gateway may have substituted. Routing
    // finds none when, for example, an organization enforcing its own gateway
    // can't use the chosen model.
    if (invocation.resolvedModel === undefined)
      throw new VoiceReplyModelUnavailableError(
        "Your AI gateway doesn't offer the model voice uses.",
      );
    const runModel = invocation.resolvedModel;
    const substituted = runModel !== choice.model;
    if (invocation.harness === 'codex' && unconnectedCodexBlocked())
      throw new VoiceReplyModelUnavailableError(
        "The model voice would use runs on Codex, which isn't connected.",
      );
    // A substitute must be allowed too.
    if (substituted) await refuseIfBlocked(runModel);
    ranModel = runModel;
    // Clamped for the model and route that run: a substitute or an AI
    // Credits route may support fewer levels than the chosen model.
    const thinkingLevel = clampThinkingLevelForModel(
      choice.thinkingLevel,
      runModel,
      undefined,
      invocation.aiCreditsRouted,
    );
    // Codex settings for the run: the chosen model's own when nothing
    // changed, otherwise rebuilt for the clamped level. A substitute runs at
    // standard speed, since a gateway route may not offer a saved fast speed.
    const modelConfig =
      invocation.harness !== 'codex'
        ? undefined
        : !substituted && thinkingLevel === choice.thinkingLevel
          ? choice.modelConfig
          : resolveProviderModelConfig(
              'codex',
              { thinkingLevel },
              substituted ? undefined : choice.modelConfigDefaults,
            );
    if (substituted || invocation.modelGatewayRouted === true)
      markObservedHelperTaskModel(taskKey, runModel, invocation, modelConfig);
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
        model: runModel,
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
                  model: invocation.sdkModel ?? runModel,
                  systemPrompt: request.systemPrompt,
                  userMessage: request.userMessage,
                  combinedPrompt: request.userMessage,
                  schema: request.schema,
                  thinkingLevel,
                  modelConfig,
                  localMemoryEnabled,
                  permissionMode: 'report-only',
                  ...workspace,
                  isResult: request.isResult,
                  codexConfigOverride: invocation.codexConfig,
                  waitForQuotaRecovery: invocation.waitForQuotaRecovery,
                  abortController,
                  onTransientRetry,
                })
              : await runDesktopClaudeStructuredHelperQuery({
                  spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
                  repoPath: app.getPath('userData'),
                  model: invocation.sdkModel ?? runModel,
                  provider:
                    invocation.providerType === 'ollama' ? 'ollama' : 'claude',
                  maxTurns: 1,
                  ...workspace,
                  tools: [],
                  systemPrompt: request.systemPrompt,
                  userMessage: request.userMessage,
                  thinkingLevel,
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
        model: ranModel,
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
