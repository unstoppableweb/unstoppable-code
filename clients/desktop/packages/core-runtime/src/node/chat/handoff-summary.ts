import { buildHandoffSummaryInputFromTranscript } from '@canopy/agent-transcript';
import {
  CORE_CHAT_HANDOFF_SUMMARY_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS,
  type CoreChatHandoffSummaryGenerateParams,
  type CoreChatHandoffSummaryGenerateResult,
  type CoreChatHandoffSummaryModelConfig,
  type CoreChatHandoffSummaryModelUnavailable,
  type CoreChatHandoffSummaryThinkingLevel,
  type CoreChatHandoffSummaryUnavailableReason,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import { DEFAULT_HANDOFF_SUMMARY_MODEL } from '@canopy/protocol/preferences';
import { THINKING_LEVELS, type ThinkingLevel } from '@canopy/protocol/thinking';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  HelperOnDeviceUnavailableError,
  type StructuredHelperService,
} from '../agent/helpers';
import { AgentHostRouteUnavailableError } from '../agent/host-requests/broker';
import { isValidId } from '../identifiers';

export { buildHandoffSummaryInputFromTranscript };

export const CORE_CHAT_HANDOFF_SUMMARY_OPERATIONS: readonly string[] = [
  'core.chat.handoffSummary.generate',
];

export const HANDOFF_SUMMARY_SYSTEM_PROMPT =
  'You are summarizing a chat conversation that will be handed off to a new session. Create a concise summary that gives the receiving assistant full context to continue. Include: key decisions made, current state of work, pending tasks, relevant file paths, and important code changes. Frame this as a briefing for picking up exactly where the last session left off.';

export const SUMMARY_MODEL_POLICY_REFUSAL =
  'Summary generation was skipped: this model is blocked by your organization policy.';

const DEFAULT_HANDOFF_SUMMARY_TIMEOUT_MS = 120_000;

const HANDOFF_SUMMARY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
  },
  required: ['summary'],
};

export interface HandoffSummaryPreferencesSnapshot {
  readonly handoffSummaryModel?: string;
  readonly handoffSummaryThinkingLevel?: ThinkingLevel;
  readonly providerModelConfigDefaults?: Readonly<Record<string, unknown>>;
  readonly localMemoryEnabled?: boolean;
}

export interface CoreChatHandoffSummaryHost {
  readonly dataRoot: string;
  readPreferences(): Promise<HandoffSummaryPreferencesSnapshot | undefined>;
  findModelProblem(
    model: string,
  ): CoreChatHandoffSummaryUnavailableReason | undefined;
  isOllamaModel(model: string): boolean;
  resolveCodexModelConfig(
    thinkingLevel: CoreChatHandoffSummaryThinkingLevel,
    providerDefaults: Readonly<Record<string, unknown>> | undefined,
  ): CoreChatHandoffSummaryModelConfig | undefined;
  admitScope(
    projectId: string,
    worktreeId: string,
    signal: AbortSignal,
  ): Promise<void>;
  readTranscriptForHandoff(
    projectId: string,
    worktreeId: string,
    chatId: string,
    signal: AbortSignal,
  ): Promise<string>;
  helperService(): StructuredHelperService | undefined;
  onError?(message: string, error: unknown): void;
  readonly timeoutMs?: number;
}

export const HANDOFF_SUMMARY_FAILED_MESSAGE =
  'Handoff summary generation failed.';

interface HandoffSummaryPayload {
  readonly summary: string;
}

function isHandoffSummaryPayload(
  value: unknown,
): value is HandoffSummaryPayload {
  if (typeof value !== 'object' || value === null) return false;
  const summary: unknown = Reflect.get(value, 'summary');
  return typeof summary === 'string' && summary.trim().length > 0;
}

function isValidScopeProjectId(value: string): boolean {
  return isValidId(value) || isReservedProjectId(value);
}

function buildModelUnavailable(
  host: Pick<CoreChatHandoffSummaryHost, 'findModelProblem'>,
  model: string,
  reason: CoreChatHandoffSummaryUnavailableReason,
): CoreChatHandoffSummaryModelUnavailable {
  const offerDefault =
    model !== DEFAULT_HANDOFF_SUMMARY_MODEL &&
    host.findModelProblem(DEFAULT_HANDOFF_SUMMARY_MODEL) === undefined;
  return {
    model,
    reason,
    ...(offerDefault ? { defaultModel: DEFAULT_HANDOFF_SUMMARY_MODEL } : {}),
  };
}

function isHelperPolicyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === SUMMARY_MODEL_POLICY_REFUSAL ||
    error.name === 'HelperPolicyBlockedError'
  );
}

function isHelperNoBillingError(error: unknown): error is Error {
  return error instanceof Error && error.name === 'HelperNoBillingSourceError';
}

function usageOrUndefined(
  usage: WorkerAgentHelperUsage | undefined,
): WorkerAgentHelperUsage | undefined {
  if (!usage) return undefined;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function normalizeHandoffThinkingLevel(
  level: string | undefined,
): CoreChatHandoffSummaryThinkingLevel {
  return THINKING_LEVELS.find((candidate) => candidate === level) ?? 'off';
}

function toAgentModelConfig(
  config: CoreChatHandoffSummaryModelConfig | undefined,
):
  | {
      readonly thinkingLevel?: CoreChatHandoffSummaryThinkingLevel;
      readonly fastMode?: boolean;
      readonly contextWindow?: CoreChatHandoffSummaryModelConfig['contextWindow'];
      readonly speed?: CoreChatHandoffSummaryModelConfig['speed'];
    }
  | undefined {
  if (!config) return undefined;
  const thinkingLevel =
    config.thinkingLevel !== undefined
      ? normalizeHandoffThinkingLevel(config.thinkingLevel)
      : undefined;
  return {
    ...(thinkingLevel !== undefined && { thinkingLevel }),
    ...(config.fastMode !== undefined && { fastMode: config.fastMode }),
    ...(config.contextWindow !== undefined && {
      contextWindow: config.contextWindow,
    }),
    ...(config.speed !== undefined && { speed: config.speed }),
  };
}

export async function generateChatHandoffSummary(
  host: CoreChatHandoffSummaryHost,
  params: CoreChatHandoffSummaryGenerateParams,
  signal: AbortSignal,
): Promise<CoreChatHandoffSummaryGenerateResult> {
  if (
    !isValidScopeProjectId(params.projectId) ||
    !isValidId(params.worktreeId)
  ) {
    throw canopyInvalidArgumentError('Invalid projectId or worktreeId.');
  }
  if (params.chatId !== undefined && !isValidId(params.chatId)) {
    throw canopyInvalidArgumentError('Invalid chatId.');
  }
  if (signal.aborted) throw canopyCancelledError();

  const preferences = await host.readPreferences();
  const model =
    params.model ??
    (params.useDefaultModel === true
      ? DEFAULT_HANDOFF_SUMMARY_MODEL
      : (preferences?.handoffSummaryModel ?? DEFAULT_HANDOFF_SUMMARY_MODEL));

  if (params.model === undefined) {
    const problem = host.findModelProblem(model);
    if (problem) {
      return {
        modelUnavailable: buildModelUnavailable(host, model, problem),
      };
    }
  }

  const thinkingLevel = normalizeHandoffThinkingLevel(
    preferences?.handoffSummaryThinkingLevel,
  );
  const modelConfig = host.resolveCodexModelConfig(
    thinkingLevel,
    preferences?.providerModelConfigDefaults,
  );

  await host.admitScope(params.projectId, params.worktreeId, signal);
  if (signal.aborted) throw canopyCancelledError();

  const hostBuiltChatId =
    params.kind === 'continue-on-other-harness' ||
    params.kind === 'oversized-chat'
      ? params.chatId
      : undefined;

  let conversationText = params.conversationText ?? '';
  let resolvedConversationText: string | undefined;
  if (hostBuiltChatId) {
    conversationText = await host.readTranscriptForHandoff(
      params.projectId,
      params.worktreeId,
      hostBuiltChatId,
      signal,
    );
    resolvedConversationText = conversationText;
  }

  if (signal.aborted) throw canopyCancelledError();
  if (!conversationText.trim()) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.chat.handoffSummary.emptyConversation',
      message: 'No conversation to summarize.',
      retry: { kind: 'never' },
    });
  }

  const service = host.helperService();
  if (!service) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      code: 'core.chat.handoffSummary.unavailable',
      message: 'The background service cannot run handoff summaries.',
      retry: { kind: 'never' },
    });
  }

  const isLocal = host.isOllamaModel(model);
  const prompt = `Create a handoff summary for the following conversation.

Return ONLY the summary text, with no wrapping code fences.

---

${conversationText}`;

  const timeoutMs = host.timeoutMs ?? DEFAULT_HANDOFF_SUMMARY_TIMEOUT_MS;
  const attemptController = new AbortController();
  const forwardAbort = (): void => attemptController.abort(signal.reason);
  signal.addEventListener('abort', forwardAbort, { once: true });

  try {
    const helperModelConfig = toAgentModelConfig(modelConfig);
    const outcome = await service.run<HandoffSummaryPayload>({
      kind: 'chat_handoff_summary',
      runnerKind: 'handoff_summary',
      label: 'Handoff Summary',
      model,
      thinkingLevel,
      ...(helperModelConfig !== undefined && {
        modelConfig: helperModelConfig,
      }),
      workspaceId: params.projectId,
      ...(params.workOwner !== undefined && { workOwner: params.workOwner }),
      cwd: host.dataRoot,
      systemPrompt: HANDOFF_SUMMARY_SYSTEM_PROMPT,
      userMessage: prompt,
      schema: HANDOFF_SUMMARY_SCHEMA,
      maxTurns: 2,
      timeoutMs,
      localMemoryEnabled: preferences?.localMemoryEnabled === true,
      routing: {
        onDeviceOnly: isLocal,
        ...(isLocal ? { preserveModelSelection: true } : {}),
      },
      policyRefusalMessage: SUMMARY_MODEL_POLICY_REFUSAL,
      isolated: true,
      signal: attemptController.signal,
      abortController: attemptController,
      isResult: isHandoffSummaryPayload,
    });

    if (!outcome.value) {
      throw new CanopyOperationError({
        kind: 'internal',
        code: 'core.chat.handoffSummary.failed',
        message: 'Summary generation returned no content.',
        retry: { kind: 'never' },
      });
    }

    const usage = usageOrUndefined(outcome.usage);
    return {
      summary: outcome.value.summary.trim(),
      ...(resolvedConversationText !== undefined && {
        resolvedConversationText,
      }),
      model,
      thinkingLevel,
      ...(modelConfig !== undefined && { modelConfig }),
      ...(usage !== undefined && { usage }),
    };
  } catch (error) {
    if (signal.aborted) throw canopyCancelledError();
    if (error instanceof CanopyOperationError) {
      throw error;
    }
    if (isHelperPolicyError(error)) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'core.chat.handoffSummary.policyBlocked',
        message: SUMMARY_MODEL_POLICY_REFUSAL,
        retry: { kind: 'never' },
      });
    }
    if (isHelperNoBillingError(error)) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.handoffSummary.noBillingSource',
        message: error.message,
        retry: { kind: 'never' },
      });
    }
    if (isLocal && error instanceof HelperOnDeviceUnavailableError) {
      return {
        modelUnavailable: buildModelUnavailable(
          host,
          model,
          'local-unavailable',
        ),
        ...(resolvedConversationText !== undefined && {
          resolvedConversationText,
        }),
      };
    }
    if (
      !isLocal &&
      error instanceof AgentHostRouteUnavailableError &&
      WORKER_AGENT_HELPER_ROUTE_UNAVAILABLE_REASONS.includes(error.reason)
    ) {
      return {
        deferredToMainProxyRoute: {
          model,
          thinkingLevel,
          ...(modelConfig !== undefined && { modelConfig }),
          ...(resolvedConversationText !== undefined && {
            conversationText: resolvedConversationText,
          }),
        },
        model,
        thinkingLevel,
        ...(modelConfig !== undefined && { modelConfig }),
      };
    }
    host.onError?.('Handoff summary generation failed', error);
    throw new CanopyOperationError({
      kind: 'internal',
      code: 'core.chat.handoffSummary.failed',
      message: HANDOFF_SUMMARY_FAILED_MESSAGE,
      retry: { kind: 'never' },
    });
  } finally {
    signal.removeEventListener('abort', forwardAbort);
  }
}

export function createCoreChatHandoffSummaryModule(
  host: CoreChatHandoffSummaryHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.chat.handoffSummary',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CHAT_HANDOFF_SUMMARY_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.handoffSummary.generate': async (params, context) => {
          if (!isDesktopPeerCaller(context.caller)) {
            throw canopyPermissionDeniedError(
              'Handoff summary generation is restricted to the desktop peer.',
            );
          }
          return generateChatHandoffSummary(host, params, context.signal);
        },
      },
      streams: {},
    },
  });
}
