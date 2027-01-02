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

export function isGeneratedInputRequest(request: InputMarkers): boolean {
  return classifyInputRequest(request) !== 'ordinary';
}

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
    request.initiationSource === 'automation'
  )
    return 'continuation';
  return 'person';
}
