import { inputRequestNonApprovalSignature } from '@canopy/desktop-shared/chat-input-delivery';
import { codexServiceTierForModelConfig } from '@canopy/execution-engine/lib/codex-model-config';
import {
  isInheritingAgentModel,
  resolveProviderModelConfig,
  type ChatSendMessageRequest,
  type ResolvedAgentModelConfig,
} from '@canopy/desktop-shared/types';
import { buildModelConfigInput } from '../lib/model-config-input';
import type { AgentSession, SteeringTarget } from './types';

const dispatchedModelConfigs = new WeakMap<
  AgentSession,
  {
    turnId: string;
    modelConfig: Readonly<ResolvedAgentModelConfig>;
    /** The dispatched request's non-approval settings (CAN-8967). */
    signature?: string;
  }
>();

/**
 * What ordinary dispatch would use for `request` now: its model config with
 * the current provider defaults, and its instructions snapshot, else the live
 * session's. An unreadable preferences file, a model chosen at dispatch, AI
 * Credits routing on the follow-up, a model config dispatch refuses, or no
 * snapshot resolves to nothing; a missing file uses the defaults (CAN-8967,
 * CAN-9617). `defaultsCurrent` says, synchronously, whether the provider
 * defaults this read are still the current ones.
 */
async function resolveFollowUp(request: ChatSendMessageRequest): Promise<
  | {
      modelConfig: ResolvedAgentModelConfig;
      globalInstructionsSnapshot: string;
      defaultsCurrent: () => boolean;
    }
  | undefined
> {
  // A model chosen at dispatch (none, an inheriting Agent, Auto) can differ.
  const model = request.model;
  if (
    model === undefined ||
    isInheritingAgentModel(model) ||
    request.modelSelectionMode === 'auto' ||
    request.aiCreditsRouting !== undefined
  )
    return undefined;
  try {
    const [
      { readPreferencesFileDetailed, getProviderModelConfigDefaultsRevision },
      { getSessionGlobalInstructionsSnapshot },
    ] = await Promise.all([
      import('../lib/preferences-store'),
      import('./session-manager'),
    ]);
    const { projectId, worktreeId, chatId } = request;
    // Taken before the read: a change the read may miss moves the revision.
    const defaultsRevision = getProviderModelConfigDefaultsRevision();
    const preferences = await readPreferencesFileDetailed();
    if (preferences.authority === 'unreadable') return undefined;
    const { providerModelConfigDefaults } = preferences.preferences;
    const globalInstructionsSnapshot =
      request.globalInstructionsSnapshot ??
      getSessionGlobalInstructionsSnapshot(projectId, worktreeId, chatId);
    if (globalInstructionsSnapshot === undefined) return undefined;
    // Dispatch's own read, which validates the speed before normalizing it:
    // a contradictory pair throws instead of reading as Regular (CAN-9617).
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
        getProviderModelConfigDefaultsRevision() === defaultsRevision,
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
    // An AI Credits-routed turn has no signature, so it never auto-steers.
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

/**
 * A typed steer joins `turnId` only when the settings that turn was
 * dispatched with on this session object, and the effective effort it
 * resolved, equal what ordinary dispatch would use for the follow-up now; the
 * turn must also have applied that effort and the follow-up's service tier and
 * context window, and must have started outside AI Credits (CAN-8967,
 * CAN-9617). A turn this record did not capture, or any applied setting that
 * is unknown, never matches: the input stays queued.
 *
 * Returns the native turn these reads describe, pinned in the same
 * synchronous step, so the steer can go only to that turn; a turn the session
 * adopts later never inherits this check. `stillMatches` repeats the same
 * reads synchronously against the same follow-up, for the claim's
 * publication boundary, and refuses once the provider defaults that follow-up
 * was resolved from may have changed: the defaults read is async, so it
 * cannot run again there (CAN-9617).
 */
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
    // The route Codex started this turn with, not the session's registration
    // decision: dispatch can route a session registered as native. Unknown
    // never matches.
    session?.getAppliedCodexAiCreditsRouted?.(turnId) === false &&
    applied.thinkingLevel === dispatched.thinkingLevel &&
    followUp.modelConfig.thinkingLevel === dispatched.thinkingLevel &&
    // The tier the pinned turn started with, not the speed captured at
    // dispatch: admission can change it. Unknown never matches (CAN-9617).
    session?.getAppliedCodexServiceTier?.(turnId) ===
      codexServiceTierForModelConfig(followUp.modelConfig) &&
    // The window Codex applied, not the one dispatched: an unresolved window
    // falls back to the model default. Unknown never matches.
    (followUp.modelConfig.contextWindow ?? 'model-default') ===
      session?.getAppliedCodexContextWindow?.() &&
    captured.signature ===
      inputRequestNonApprovalSignature({
        ...request,
        globalInstructionsSnapshot: followUp.globalInstructionsSnapshot,
      });
  return matches ? target : undefined;
}
