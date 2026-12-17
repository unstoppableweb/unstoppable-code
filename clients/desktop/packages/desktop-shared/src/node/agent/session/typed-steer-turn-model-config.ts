import {
  agentSessionHostPort,
  type AgentSession,
  type ChatSendMessageRequest,
  type ResolvedAgentModelConfig,
  type SteeringTarget,
  type TypedSteerAppliedSettings,
} from '@canopy/core-runtime/node/agent/session';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import type { ChatSteeringCapabilities } from '@canopy/protocol/remote-control/shell';
import { isDirectChatTurn } from '@canopy/agent-transcript/chat-state/input-request-kind';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import { inputRequestNonApprovalSignature } from '../../../chat-input-delivery';
import {
  isInheritingAgentModel,
  resolveProviderModelConfig,
} from '../../../types';
import { buildModelConfigInput } from '../../lib/model-config-input';
import { getSessionGlobalInstructionsSnapshot } from './session-manager';

const dispatchedModelConfigs = new WeakMap<
  AgentSession,
  {
    turnId: string;
    modelConfig: Readonly<ResolvedAgentModelConfig>;
    /** What a follow-up must share with the dispatch ({@link typedSteerSignature}). */
    signature?: string;
    /** A host's own dispatch-time checks a follow-up must still pass. */
    admitsFollowUp?: TypedSteerFollowUpCheck;
  }
>();

/** Resolves true only when a dispatch of `followUp` would pass the same checks. */
export type TypedSteerFollowUpCheck = (
  followUp: ChatSendMessageRequest,
) => Promise<boolean>;

type TypedSteerProvider = ChatSteeringCapabilities['provider'];

async function resolveFollowUp(
  request: ChatSendMessageRequest,
  provider: TypedSteerProvider,
): Promise<
  | {
      modelConfig: ResolvedAgentModelConfig;
      globalInstructionsSnapshot: string;
      defaultsCurrent: () => boolean;
    }
  | undefined
> {
  const model = request.model;
  if (
    model === undefined ||
    isInheritingAgentModel(model) ||
    request.modelSelectionMode === 'auto' ||
    request.aiCreditsRouting !== undefined
  )
    return undefined;
  try {
    const preferencesPort = agentSessionHostPort();
    const { projectId, worktreeId, chatId } = request;
    const defaultsRevision =
      preferencesPort.getProviderModelConfigDefaultsRevision();
    const preferences = await preferencesPort.readPreferencesFileDetailed();
    if (preferences.authority === 'unreadable') return undefined;
    const { providerModelConfigDefaults } = preferences.preferences;
    const globalInstructionsSnapshot =
      request.globalInstructionsSnapshot ??
      getSessionGlobalInstructionsSnapshot(projectId, worktreeId, chatId);
    if (globalInstructionsSnapshot === undefined) return undefined;
    const modelConfig = resolveProviderModelConfig(
      provider,
      {
        thinkingLevel: request.thinkingLevel,
        modelConfig: buildModelConfigInput(request.modelConfig, {
          thinkingLevel: request.thinkingLevel,
          codexFastModeEnabled: request.codexFastModeEnabled,
        }),
      },
      providerModelConfigDefaults,
    );
    return {
      modelConfig,
      globalInstructionsSnapshot,
      defaultsCurrent: () =>
        preferencesPort.getProviderModelConfigDefaultsRevision() ===
        defaultsRevision,
    };
  } catch {
    return undefined;
  }
}

/**
 * What a dispatched request and a typed follow-up must share, computed the
 * same way for both; undefined never matches. A turn that does not run the
 * request's own settings never takes a typed steer: a quick turn's one-turn
 * cap (CAN-10286), Run now's live session settings and a one-turn override
 * (CAN-10287).
 *
 * A Bot chat (CAN-8542, CAN-10288) also needs: the person typing on this
 * computer (never an agent, watcher, automation, Slack, resumed, Portal or
 * paired-computer input), the model and thinking named by the request
 * (the dispatch would otherwise fill them in from Bot settings no follow-up
 * reads), and the same project context. Plugins may be left to the Bot:
 * the dispatching host's check, which every Bot turn needs
 * ({@link captureTypedSteerTurnModelConfig}), compares them.
 */
function typedSteerSignature(
  request: ChatSendMessageRequest,
): string | undefined {
  if (
    request.aiCreditsRouting !== undefined ||
    request.quickTurn === true ||
    request.useLiveSessionSettings === true ||
    request.turnOverride !== undefined
  )
    return undefined;
  const signature = inputRequestNonApprovalSignature(request);
  if (!isBotProjectId(request.projectId)) return signature;
  if (
    !isDirectChatTurn(request) ||
    (request.initiationSource !== undefined &&
      request.initiationSource !== 'user') ||
    request.remoteInput === true ||
    request.hiddenContext !== undefined ||
    request.autoResume !== undefined ||
    request.resumesInterruptedTurn === true ||
    request.asyncQuestionId !== undefined ||
    isSlackAmbientMessageId(request.userMessageId) ||
    request.model === undefined ||
    // The thinking level a dispatch resolves first (`resolveProviderModelConfig`).
    (request.modelConfig?.thinkingLevel ?? request.thinkingLevel) === undefined
  )
    return undefined;
  return JSON.stringify([signature, request.contextProjectId ?? null]);
}

export function captureTypedSteerTurnModelConfig(
  session: AgentSession,
  turnId: string,
  modelConfig: ResolvedAgentModelConfig,
  request?: ChatSendMessageRequest,
  admitsFollowUp?: TypedSteerFollowUpCheck,
): void {
  // A Bot turn takes a steer only under its dispatching host's check: the
  // Bot's mode, record and plugins live outside the request.
  const signature =
    request === undefined ||
    (isBotProjectId(request.projectId) && admitsFollowUp === undefined)
      ? undefined
      : typedSteerSignature(request);
  dispatchedModelConfigs.set(session, {
    turnId,
    modelConfig: { ...modelConfig },
    ...(signature === undefined ? {} : { signature }),
    ...(admitsFollowUp === undefined ? {} : { admitsFollowUp }),
  });
}

async function admittedByDispatchChecks(
  session: AgentSession | undefined,
  turnId: string,
  request: ChatSendMessageRequest,
): Promise<boolean> {
  const captured = session && dispatchedModelConfigs.get(session);
  if (captured?.turnId !== turnId) return false;
  if (captured.admitsFollowUp === undefined) return true;
  try {
    return await captured.admitsFollowUp(request);
  } catch {
    return false;
  }
}

export async function typedSteerMatchesTurn(
  session: AgentSession | undefined,
  provider: TypedSteerProvider,
  turnId: string,
  request: ChatSendMessageRequest,
): Promise<
  { target: SteeringTarget; stillMatches: () => boolean } | undefined
> {
  const [followUp, admitted] = await Promise.all([
    resolveFollowUp(request, provider),
    admittedByDispatchChecks(session, turnId, request),
  ]);
  if (!admitted) return undefined;
  const target = matchingTarget(session, provider, turnId, request, followUp);
  if (target === undefined) return undefined;
  return {
    target,
    stillMatches: () => {
      if (!followUp?.defaultsCurrent()) return false;
      const live = matchingTarget(session, provider, turnId, request, followUp);
      return (
        live?.sessionId === target.sessionId && live.turnId === target.turnId
      );
    },
  };
}

/**
 * The settings a turn must have applied for `followUp` to join it: what a
 * dispatch of the follow-up would start, never through AI Credits.
 */
function expectedAppliedSettings(
  provider: TypedSteerProvider,
  followUp: ResolvedAgentModelConfig,
): TypedSteerAppliedSettings {
  return {
    provider,
    thinkingLevel: followUp.thinkingLevel,
    aiCreditsRouted: false,
    ...(provider === 'codex'
      ? {
          serviceTier: codexServiceTierForModelConfig(followUp),
          contextWindow: followUp.contextWindow ?? 'model-default',
        }
      : {}),
  };
}

function sameAppliedSettings(
  applied: TypedSteerAppliedSettings,
  expected: TypedSteerAppliedSettings,
): boolean {
  return (
    applied.provider === expected.provider &&
    applied.thinkingLevel === expected.thinkingLevel &&
    applied.aiCreditsRouted === expected.aiCreditsRouted &&
    applied.serviceTier === expected.serviceTier &&
    applied.contextWindow === expected.contextWindow
  );
}

/**
 * The one typed steer admission rule for every provider (CAN-8967,
 * CAN-10286): the turn's applied settings are known and equal both its
 * dispatch record and the follow-up resolved from current preferences, and
 * the follow-up's other settings equal the dispatched request's.
 */
function matchingTarget(
  session: AgentSession | undefined,
  provider: TypedSteerProvider,
  turnId: string,
  request: ChatSendMessageRequest,
  followUp: Awaited<ReturnType<typeof resolveFollowUp>>,
): SteeringTarget | undefined {
  if (!session || session.isDisposed?.() === true) return undefined;
  const target = session.getSteeringTarget?.();
  const captured = dispatchedModelConfigs.get(session);
  const applied = session.getTypedSteerAppliedSettings?.(turnId);
  const matches =
    target !== undefined &&
    captured?.turnId === turnId &&
    captured.signature !== undefined &&
    applied !== undefined &&
    followUp !== undefined &&
    applied.thinkingLevel === captured.modelConfig.thinkingLevel &&
    sameAppliedSettings(
      applied,
      expectedAppliedSettings(provider, followUp.modelConfig),
    ) &&
    captured.signature ===
      typedSteerSignature({
        ...request,
        globalInstructionsSnapshot: followUp.globalInstructionsSnapshot,
      });
  return matches ? target : undefined;
}
