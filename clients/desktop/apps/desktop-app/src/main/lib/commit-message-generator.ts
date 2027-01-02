import {
  runHelperThroughWorker,
  linkHelperAbort,
} from '../helper-runs/helper-runs';
import {
  clampThinkingLevelForModel,
  getExecutionHarnessForModel,
  getModelSource,
  type AiCreditsRoutingMode,
  type ChatModel,
  type ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { detectClaudeQuotaReached } from '@canopy/desktop-shared/remote-control/provider-usage-limit';
import type { HelperTranscriptObserver } from '@canopy/desktop-shared/lib/helper-transcript';
import {
  generateCommitMessageWithUsage,
  type GenerateCommitMessageOptions,
} from '@canopy/desktop-shared/lib/commit-message-generator';
import {
  formatBranchAsTitle,
  getStructuredHelperQueryErrorUsage,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import {
  resolveHelperInvocation,
  resolveHelperWorkOwner,
  type HelperInvocation,
} from '../ollama/helper-invocation';
import { startQuotaObservation } from '../agents/ai-credits-quota-state';
import { markLimitReachedIn } from '../agents/claude-limit-login';
import {
  isHelperNoBillingSourceError,
  type HelperNoBillingSourceProvider,
} from '@canopy/desktop-shared/node/agent/helper-no-billing-source';
import {
  isGatewayOnlyModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isDemotedForQuota } from './commit-generation-model-candidates';
import { logMainProcessWarn } from './main-process-logging';
import { isModelBlockedByStoredPolicy } from './model-policy-state';
import {
  buildHelperPluginRunOptions,
  finalizeObservedHelperTask,
  markObservedHelperTaskAiCreditsRouted,
  startObservedHelperTask,
  type HelperAuditContext,
} from './helper-observed-task';
import { createHelperTranscriptObserver } from './helper-transcript-observer';
import { runWithOptionalHelperPlugins } from './helper-plugin-resolution';
import { readLocalMemoryEnabledPreference } from './preferences-store';
import {
  codexStructuredHelperRunner,
  createStructuredHelperRunner,
  structuredHelperReadOnlyPermission,
} from '../integration/structured-helper-dispatch';

export type { GenerateCommitMessageOptions } from '@canopy/desktop-shared/lib/commit-message-generator';

export interface GenerateCommitMessageAuditContext extends HelperAuditContext {
  chatId?: string;
}

const COMMIT_MESSAGE_MODEL_POLICY_REFUSAL =
  'Commit message generation was skipped: this model is blocked by your organization policy.';

const COMMIT_MESSAGE_NO_USABLE_RESULT =
  'Commit message generation failed: the model returned no usable message.';

export const COMMIT_MESSAGE_ATTEMPT_TIMEOUT_MS = 30_000;

const COMMIT_MESSAGE_ATTEMPT_TIMEOUT =
  'Commit message generation timed out after 30 seconds.';

export interface GenerateObservedCommitMessageOptions extends Omit<
  GenerateCommitMessageOptions,
  'localMemoryEnabled'
> {
  auditContext?: GenerateCommitMessageAuditContext;
  pluginSelections?: ChatTabPluginSelections;
  fallbackModels?: ChatModel[];
  aiCreditsRoutingMode?: AiCreditsRoutingMode;
}

type CommitMessageAttemptOutcome =
  | { outcome: 'success'; message: string }
  | { outcome: 'failed' }
  | { outcome: 'refused'; provider: HelperNoBillingSourceProvider };

function sharesNoBillingSourceRefusal(
  model: ChatModel,
  refusedProviders: ReadonlySet<HelperNoBillingSourceProvider>,
): boolean {
  if (refusedProviders.size === 0 || getModelSource(model) === 'ollama') {
    return false;
  }
  if (
    isGatewayOnlyModel(model) ||
    resolveGatewayModelEntry(model)?.origin === 'org-gateway'
  ) {
    return false;
  }
  const harness = getExecutionHarnessForModel(model);
  return (
    (harness === 'claude' || harness === 'codex') &&
    refusedProviders.has(harness)
  );
}

export async function generateCommitMessage(
  options: GenerateObservedCommitMessageOptions,
): Promise<string> {
  const {
    fallbackModels = [],
    aiCreditsRoutingMode,
    ...attemptOptions
  } = options;
  let attemptIndex = 0;
  const refusedProviders = new Set<HelperNoBillingSourceProvider>();
  const tryCandidate = async (model: ChatModel): Promise<string | null> => {
    options.abortController?.signal.throwIfAborted();
    if (sharesNoBillingSourceRefusal(model, refusedProviders)) {
      return null;
    }
    const attempt = await attemptCommitMessageWithModel(
      model,
      attemptOptions,
      attemptIndex++,
      fallbackModels.length === 0,
    );
    if (attempt.outcome === 'refused') {
      refusedProviders.add(attempt.provider);
    }
    return attempt.outcome === 'success' ? attempt.message : null;
  };
  const deferred: ChatModel[] = [];
  for (const model of [options.model, ...fallbackModels]) {
    if (isDemotedForQuota(model, aiCreditsRoutingMode)) {
      deferred.push(model);
      continue;
    }
    const message = await tryCandidate(model);
    if (message !== null) {
      return message;
    }
  }
  for (const model of deferred) {
    const message = await tryCandidate(model);
    if (message !== null) {
      return message;
    }
  }
  options.abortController?.signal.throwIfAborted();
  return formatBranchAsTitle(options.branchName);
}

interface AttemptDeadline {
  readonly promise: Promise<never>;
  readonly timedOut: () => boolean;
  readonly clear: () => void;
}

const NO_ATTEMPT_DEADLINE: AttemptDeadline = {
  promise: new Promise<never>(() => undefined),
  timedOut: () => false,
  clear: () => undefined,
};

function startAttemptDeadline(controller: AbortController): AttemptDeadline {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const error = new Error(COMMIT_MESSAGE_ATTEMPT_TIMEOUT);
      controller.abort(error);
      reject(error);
    }, COMMIT_MESSAGE_ATTEMPT_TIMEOUT_MS);
  });
  promise.catch(() => undefined);
  return {
    promise,
    timedOut: () => timedOut,
    clear: () => clearTimeout(timer),
  };
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyUsageLimit(
  invocation: HelperInvocation,
  model: ChatModel,
  events: readonly unknown[],
  error: unknown,
): ReturnType<typeof classifyAgentFailure> {
  const provider = invocation.providerType;
  const classification = classifyAgentFailure({
    provider,
    model: invocation.sdkModel ?? model,
    accountScope: invocation.aiCreditsRouted ? 'ai_credits' : 'native',
    events,
    error,
  });
  if (classification?.kind !== 'provider_usage_limit') {
    return null;
  }
  if (
    classification.code === 'http_429' &&
    !(provider === 'claude' && events.some(detectClaudeQuotaReached))
  ) {
    return null;
  }
  return classification;
}

async function recordNativeUsageLimit(
  invocation: HelperInvocation,
  model: ChatModel,
  events: readonly unknown[],
  error: unknown,
  workspaceId: string | undefined,
): Promise<void> {
  if (invocation.accountProxyRouted === true) {
    return;
  }
  const provider = invocation.providerType;
  const classification = classifyUsageLimit(invocation, model, events, error);
  if (classification?.account_scope !== 'native') {
    return;
  }
  const resetsAt = classification.resets_at
    ? Date.parse(classification.resets_at)
    : undefined;
  await markLimitReachedIn(
    workspaceId,
    'agent',
    provider,
    resetsAt,
    startQuotaObservation(),
  );
}

async function attemptCommitMessageWithModel(
  model: ChatModel,
  options: Omit<
    GenerateObservedCommitMessageOptions,
    'fallbackModels' | 'aiCreditsRoutingMode'
  >,
  attemptIndex: number,
  allowQuotaWait: boolean,
): Promise<CommitMessageAttemptOutcome> {
  const taskKey = `helper:commit-message:${options.repoPath}:${Date.now()}:${attemptIndex}`;
  const auditContext = options.auditContext;
  try {
    startObservedHelperTask({
      taskKey,
      eventType: 'commit_message_generation',
      label: 'Commit Message',
      model,
      auditContext,
      chatId: auditContext?.chatId,
    });
  } catch (error) {
    logMainProcessWarn(
      `[commit-message] Skipping commit message model ${model}: ${errorDetail(error)}`,
    );
    return { outcome: 'failed' };
  }

  const effectiveWorkspaceId = options.workspaceId ?? auditContext?.projectId;

  const events: unknown[] = [];
  let invocation: HelperInvocation | undefined;
  const callerSignal = options.abortController?.signal;
  const attemptController = new AbortController();
  const forwardCallerAbort = (): void =>
    attemptController.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    forwardCallerAbort();
  } else {
    callerSignal?.addEventListener('abort', forwardCallerAbort, { once: true });
  }
  const deadline = allowQuotaWait
    ? NO_ATTEMPT_DEADLINE
    : startAttemptDeadline(attemptController);
  let finalized = false;
  const finalizeAttempt = (
    ...args: Parameters<typeof finalizeObservedHelperTask> extends [
      string,
      ...infer Rest,
    ]
      ? Rest
      : never
  ): void => {
    if (finalized) {
      return;
    }
    finalized = true;
    finalizeObservedHelperTask(taskKey, ...args);
  };
  try {
    const work = (async (): Promise<CommitMessageAttemptOutcome> => {
      const workOwner = await resolveHelperWorkOwner({
        ...(effectiveWorkspaceId ? { workspaceId: effectiveWorkspaceId } : {}),
      });
      if (await isModelBlockedByStoredPolicy(model, workOwner)) {
        finalizeAttempt('failure', COMMIT_MESSAGE_MODEL_POLICY_REFUSAL);
        return { outcome: 'failed' };
      }

      const resolvedInvocation = await resolveHelperInvocation(
        model,
        undefined,
        {
          signal: attemptController.signal,
          ...(effectiveWorkspaceId !== undefined
            ? { workspaceId: effectiveWorkspaceId }
            : {}),
        },
      );
      if (deadline.timedOut()) {
        resolvedInvocation.dispose?.();
        return { outcome: 'failed' };
      }
      invocation = resolvedInvocation;
      markObservedHelperTaskAiCreditsRouted(
        taskKey,
        resolvedInvocation.aiCreditsRouted,
        resolvedInvocation.accountProxyRouted === true,
      );
      const localMemoryEnabled = await readLocalMemoryEnabledPreference();
      const auditObserver = createHelperTranscriptObserver(taskKey);
      const transcriptObserver: HelperTranscriptObserver = {
        ...auditObserver,
        appendEvent: (event) => {
          events.push(event);
          return auditObserver.appendEvent(event);
        },
      };
      const result = await runHelperThroughWorker({
        kind: 'commit_message_generation',
        model,
        scope: {
          ...(effectiveWorkspaceId !== undefined
            ? { workspaceId: effectiveWorkspaceId }
            : {}),
          ...(auditContext?.worktreeId !== undefined
            ? { worktreeId: auditContext.worktreeId }
            : {}),
          ...(auditContext?.chatId !== undefined
            ? { chatId: auditContext.chatId }
            : {}),
        },
        origin: 'client',
        workOwner,
        signal: attemptController.signal,
        launch: async (workerSignal) => {
          const unlink = linkHelperAbort(workerSignal, attemptController);
          try {
            return await runWithOptionalHelperPlugins(
              buildHelperPluginRunOptions({
                helperName: 'commit-message',
                model,
                pluginSelections: options.pluginSelections,
                auditContext,
              }),
              (pluginRuntime) =>
                generateCommitMessageWithUsage(
                  {
                    ...options,
                    abortController: attemptController,
                    localMemoryEnabled,
                    model: resolvedInvocation.sdkModel ?? model,
                    thinkingLevel: options.thinkingLevel
                      ? clampThinkingLevelForModel(
                          options.thinkingLevel,
                          resolvedInvocation.resolvedModel ?? model,
                          undefined,
                          resolvedInvocation.aiCreditsRouted,
                        )
                      : undefined,
                    workspaceId: effectiveWorkspaceId,
                    claudeEnvOverride: {
                      ...options.claudeEnvOverride,
                      ...resolvedInvocation.envOverride,
                    },
                    ...(resolvedInvocation.codexConfig
                      ? { codexConfigOverride: resolvedInvocation.codexConfig }
                      : {}),
                    executionHarness: resolvedInvocation.harness,
                    waitForQuotaRecovery: allowQuotaWait
                      ? resolvedInvocation.waitForQuotaRecovery
                      : undefined,
                    ...(allowQuotaWait
                      ? {}
                      : {
                          shouldRetryAfterError: (error: unknown): boolean =>
                            classifyUsageLimit(
                              resolvedInvocation,
                              model,
                              events,
                              error,
                            ) === null,
                        }),
                    transcriptObserver,
                    pluginRuntime,
                    codexRunner: codexStructuredHelperRunner,
                  },
                  createStructuredHelperRunner({
                    kind: 'commit_message_generation',
                    label: 'Commit Message',
                    provider:
                      resolvedInvocation.providerType === 'ollama'
                        ? 'ollama'
                        : 'claude',
                    projectId: effectiveWorkspaceId,
                    worktreeId: auditContext?.worktreeId,
                    linkTarget: auditContext
                      ? {
                          page: 'main',
                          kind: 'worktree-chat',
                          projectId: auditContext.projectId,
                          worktreeId: auditContext.worktreeId,
                          planId: auditContext.planId,
                        }
                      : undefined,
                    permission: structuredHelperReadOnlyPermission(),
                    settingSources: ['user', 'project', 'local'],
                    executionHarness: resolvedInvocation.harness,
                  }),
                ),
            );
          } finally {
            unlink();
          }
        },
        usageOf: (result) => result.usage,
      });
      if (result.source === 'model') {
        finalizeAttempt('success', undefined, result.usage);
        return { outcome: 'success', message: result.message };
      }
      const fallbackUsage = Object.values(result.usage).some(
        (value) => value !== undefined,
      )
        ? result.usage
        : undefined;
      finalizeAttempt(
        'failure',
        result.lastError === undefined
          ? COMMIT_MESSAGE_NO_USABLE_RESULT
          : errorDetail(result.lastError),
        fallbackUsage,
      );
      if (!deadline.timedOut()) {
        await recordNativeUsageLimit(
          resolvedInvocation,
          model,
          events,
          result.lastError,
          effectiveWorkspaceId,
        );
      }
      return { outcome: 'failed' };
    })();
    work.catch(() => undefined);
    return await Promise.race([work, deadline.promise]);
  } catch (error) {
    if (isHelperNoBillingSourceError(error)) {
      finalizeAttempt('cancelled', error.message);
      return { outcome: 'refused', provider: error.provider };
    }
    const callerAborted = callerSignal?.aborted === true;
    const timedOut = deadline.timedOut() && !callerAborted;
    finalizeAttempt(
      'failure',
      timedOut ? COMMIT_MESSAGE_ATTEMPT_TIMEOUT : errorDetail(error),
      timedOut ? undefined : getStructuredHelperQueryErrorUsage(error),
    );
    if (callerAborted) {
      throw error;
    }
    if (invocation && !timedOut) {
      await recordNativeUsageLimit(
        invocation,
        model,
        events,
        error,
        effectiveWorkspaceId,
      );
    }
    return { outcome: 'failed' };
  } finally {
    deadline.clear();
    callerSignal?.removeEventListener('abort', forwardCallerAbort);
    invocation?.dispose?.();
  }
}
