import {
  agentSessionHostPort,
  type AgentSession,
  type ChatSendMessageRequest,
  type ResolvedAgentModelConfig,
  type SteeringTarget,
} from '@canopy/core-runtime/node/agent/session';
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
    /** The dispatched request's non-approval settings (CAN-8967). */
    signature?: string;
  }
>();

async function resolveFollowUp(request: ChatSendMessageRequest): Promise<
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
      'codex',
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

export function captureTypedSteerTurnModelConfig(
  session: AgentSession,
  turnId: string,
  modelConfig: ResolvedAgentModelConfig,
  request?: ChatSendMessageRequest,
): void {
  dispatchedModelConfigs.set(session, {
    turnId,
    modelConfig: { ...modelConfig },
    ...(request !== undefined && request.aiCreditsRouting === undefined
      ? { signature: inputRequestNonApprovalSignature(request) }
      : {}),
  });
}

export function readTypedSteerTurnModelConfig(
  session: AgentSession | undefined,
  turnId: string,
): Readonly<ResolvedAgentModelConfig> | undefined {
  if (!session || session.isDisposed?.() === true) return undefined;
  const captured = dispatchedModelConfigs.get(session);
  if (captured?.turnId !== turnId) return undefined;
  if (!session.getAppliedCodexThinkingLevel) return captured.modelConfig;

  const thinkingLevel = session.getAppliedCodexThinkingLevel(turnId);
  return thinkingLevel === undefined
    ? undefined
    : { ...captured.modelConfig, thinkingLevel };
}

export async function typedSteerMatchesTurn(
  session: AgentSession | undefined,
  turnId: string,
  request: ChatSendMessageRequest,
): Promise<
  { target: SteeringTarget; stillMatches: () => boolean } | undefined
> {
  const followUp = await resolveFollowUp(request);
  const target = matchingTarget(session, turnId, request, followUp);
  if (target === undefined) return undefined;
  return {
    target,
    stillMatches: () => {
      if (!followUp?.defaultsCurrent()) return false;
      const live = matchingTarget(session, turnId, request, followUp);
      return (
        live?.sessionId === target.sessionId && live.turnId === target.turnId
      );
    },
  };
}

function matchingTarget(
  session: AgentSession | undefined,
  turnId: string,
  request: ChatSendMessageRequest,
  followUp: Awaited<ReturnType<typeof resolveFollowUp>>,
): SteeringTarget | undefined {
  const target = session?.getSteeringTarget?.();
  const captured = session ? dispatchedModelConfigs.get(session) : undefined;
  const applied = readTypedSteerTurnModelConfig(session, turnId);
  const dispatched = captured?.modelConfig;
  const matches =
    target !== undefined &&
    captured?.signature !== undefined &&
    dispatched !== undefined &&
    applied !== undefined &&
    followUp !== undefined &&
    session?.getAppliedCodexAiCreditsRouted?.(turnId) === false &&
    applied.thinkingLevel === dispatched.thinkingLevel &&
    followUp.modelConfig.thinkingLevel === dispatched.thinkingLevel &&
    session?.getAppliedCodexServiceTier?.(turnId) ===
      codexServiceTierForModelConfig(followUp.modelConfig) &&
    (followUp.modelConfig.contextWindow ?? 'model-default') ===
      session?.getAppliedCodexContextWindow?.() &&
    captured.signature ===
      inputRequestNonApprovalSignature({
        ...request,
        globalInstructionsSnapshot: followUp.globalInstructionsSnapshot,
      });
  return matches ? target : undefined;
}
