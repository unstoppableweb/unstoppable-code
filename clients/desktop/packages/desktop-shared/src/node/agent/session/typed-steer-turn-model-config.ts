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
    signature?: string;
    admitsFollowUp?: TypedSteerFollowUpCheck;
  }
>();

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
