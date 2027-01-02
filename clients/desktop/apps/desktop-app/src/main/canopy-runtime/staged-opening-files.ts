import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';

type Request = Pick<
  ChatSendMessageRequest,
  | 'fileReferences'
  | 'attachmentPaths'
  | 'attachmentPromptContexts'
  | 'initiationSource'
  | 'remoteInput'
  | 'agentSent'
  | 'agentSenderProvenance'
  | 'managedDelegationDeliveryId'
  | 'autoResume'
  | 'resumesInterruptedTurn'
  | 'watcherFired'
  | 'consolidatedWatcherUserMessageIds'
  | 'userMessageId'
>;

export function isLocalAutomationOpening(request: Request): boolean {
  return (
    request.initiationSource === 'automation' &&
    !request.remoteInput &&
    !request.agentSent &&
    !request.agentSenderProvenance &&
    !request.managedDelegationDeliveryId &&
    !request.autoResume &&
    !request.resumesInterruptedTurn &&
    !request.watcherFired &&
    !request.consolidatedWatcherUserMessageIds?.some(
      (id) => id !== request.userMessageId,
    )
  );
}

export function refusesStagedLocalFiles(
  request: Request,
  guarded: boolean,
): boolean {
  return (
    !!(
      request.fileReferences?.length ||
      request.attachmentPaths?.length ||
      request.attachmentPromptContexts?.length
    ) &&
    (guarded || !isLocalAutomationOpening(request))
  );
}
