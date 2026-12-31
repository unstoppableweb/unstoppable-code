import type {
  AgentTurnSource,
  UsageInitiationSource,
} from '@canopy/protocol/observability';
import type { ChatSendMessageRequest } from './types';
import { isInternalChatRequest } from './internal-chat-row';

type InputMarkers = Pick<
  ChatSendMessageRequest,
  | 'watcherFired'
  | 'asyncQuestionId'
  | 'initiationSource'
  | 'automationName'
  | 'managedDelegationDeliveryId'
>;

type InputRequestClassification =
  | 'watcher'
  | 'answer'
  | 'automation'
  | 'delegation'
  | 'ordinary';

export function classifyInputRequest(
  request: InputMarkers,
): InputRequestClassification {
  if (isInternalChatRequest(request)) return 'delegation';
  if (request.watcherFired !== undefined) return 'watcher';
  if (request.asyncQuestionId !== undefined) return 'answer';
  if (
    request.initiationSource === 'automation' &&
    request.automationName?.trim()
  )
    return 'automation';
  return 'ordinary';
}

/** Watcher, async-answer, automation and delegation input: not typed by the user. */
export function isGeneratedInputRequest(request: InputMarkers): boolean {
  return classifyInputRequest(request) !== 'ordinary';
}

/** True for a direct interactive send that can authorize a single Cursor continuation. */
export function isDirectChatTurn(
  request: InputMarkers &
    Pick<
      ChatSendMessageRequest,
      | 'internalRow'
      | 'hiddenContext'
      | 'agentSent'
      | 'automationDispatch'
      | 'deferredToolsReloadEnabledResources'
    >,
  source = request.initiationSource ?? 'user',
): boolean {
  const context = request.hiddenContext?.kind;
  return (
    (source === 'user' || source === 'portal') &&
    !isGeneratedInputRequest(request) &&
    !request.internalRow &&
    (context === undefined ||
      context === 'file-comment-instructions' ||
      context === 'plan-explore-comment-instructions' ||
      context === 'code-review-comment-instructions') &&
    !request.agentSent &&
    request.automationName === undefined &&
    request.automationDispatch === undefined &&
    request.deferredToolsReloadEnabledResources === undefined
  );
}

type TurnSourceMarkers = Pick<
  ChatSendMessageRequest,
  | 'turnSource'
  | 'initiationSource'
  | 'watcherFired'
  | 'watcherDeliveryId'
  | 'hiddenContext'
  | 'autoResume'
  | 'resumesInterruptedTurn'
  | 'delegationNoticeBatchId'
  | 'agentSent'
  | 'agentSenderProvenance'
  | 'automationName'
  | 'automationDispatch'
  | 'nativeAutomationRunInputId'
  | 'internalRow'
  | 'managedDelegationDeliveryId'
>;

/**
 * Who started a dispatched chat turn (see `AgentTurnSource`). A new automated
 * sender must carry one of the agent markers below (or set `turnSource`);
 * otherwise a bare `initiationSource: 'automation'` reads as a retry and rides
 * the chat's chain. Something sent
 * from outside the chat (another agent, a Bot, an automation, a hook) is
 * `agent`; the chat's own work picking up again (a watcher or wakeup it
 * armed, a delegate reporting back, a resume or automatic retry) is
 * `continuation`; everything else, including phone and web sends, is
 * `person`. `trigger` is the dispatcher's own turn trigger, when it set one.
 */
export function classifyTurnSource(
  request: TurnSourceMarkers,
  trigger?: UsageInitiationSource,
): AgentTurnSource {
  if (request.turnSource !== undefined) return request.turnSource;
  const context = request.hiddenContext?.kind;
  if (
    request.agentSent !== undefined ||
    request.agentSenderProvenance !== undefined ||
    context === 'agent-sender-context' ||
    request.automationName !== undefined ||
    request.automationDispatch !== undefined ||
    request.nativeAutomationRunInputId !== undefined ||
    request.internalRow !== undefined ||
    // Reads managedDelegationDeliveryId: a managed delegate's own delivery.
    isInternalChatRequest(request) ||
    request.initiationSource === 'hook' ||
    request.initiationSource === 'app_advisor' ||
    trigger === 'automation' ||
    trigger === 'hook'
  )
    return 'agent';
  if (
    request.watcherFired !== undefined ||
    request.watcherDeliveryId !== undefined ||
    context === 'canopy-watcher-event' ||
    request.delegationNoticeBatchId !== undefined ||
    request.autoResume !== undefined ||
    request.resumesInterruptedTurn === true ||
    // An automatic retry carries no other marker; every other automated
    // sender is caught above.
    request.initiationSource === 'automation'
  )
    return 'continuation';
  return 'person';
}
