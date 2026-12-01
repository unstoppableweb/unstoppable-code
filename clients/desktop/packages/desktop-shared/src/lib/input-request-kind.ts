import type { ChatSendMessageRequest } from '../types';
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
