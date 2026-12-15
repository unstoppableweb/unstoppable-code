import {
  installMessagingPort,
  type MessagingPort,
} from '@canopy/core-runtime/node/chat/host/messaging';
import * as agentChatAddress from '../agent-chat-address';
import * as automationDispatch from '../../agent-messaging/automation-dispatch';
import * as automationInfoMessage from '../../services/automation-info-message';
import * as automationRunSource from '../../agent-messaging/automation-run-source';
import * as botEntryGuard from '../../bots/bot-entry-guard';
import * as coreChatMessageCommandAdapter from '../../canopy-runtime/core-chat-message-command-adapter';
import * as memorySession from '../../bots/memory-session';
import * as primaryChat from '../../bots/primary-chat';
import * as primaryHandoff from '../../bots/primary-handoff';
import * as registry from '../../project-discovery/bots/registry';
import * as senderContext from '../../agent-messaging/sender-context';
import * as target from '../../project-discovery/bots/target';

export const messagingPort: MessagingPort = {
  automationDispatchRequestFields: (...args) =>
    automationDispatch.automationDispatchRequestFields(...args),
  agentSendTargetReadiness: (...args) =>
    senderContext.agentSendTargetReadiness(...args),
  changesAuthority: (...args) => senderContext.changesAuthority(...args),
  isAgentSenderContextError: (
    error,
  ): error is senderContext.AgentSenderContextError =>
    senderContext.isAgentSenderContextError(error),
  parseAgentSenderProvenance: (...args) =>
    senderContext.parseAgentSenderProvenance(...args),
  revalidateAgentSenderRequest: (...args) =>
    senderContext.revalidateAgentSenderRequest(...args),
  sameSender: (...args) => senderContext.sameSender(...args),
  withAgentSenderAuthority: (...args) =>
    senderContext.withAgentSenderAuthority(...args),
  workflowSteerPendingError: (...args) =>
    senderContext.workflowSteerPendingError(...args),
  isPrimaryChatProtectedError: (
    error,
  ): error is primaryChat.PrimaryChatProtectedError =>
    primaryChat.isPrimaryChatProtectedError(error),
  isRegistryPrimaryChat: (...args) =>
    primaryChat.isRegistryPrimaryChat(...args),
  primaryChatRefusal: (...args) => primaryChat.primaryChatRefusal(...args),
  isPrimaryHandoffClaimCurrent: (...args) =>
    primaryHandoff.isPrimaryHandoffClaimCurrent(...args),
  isPrimaryHandoffRequest: (...args) =>
    primaryHandoff.isPrimaryHandoffRequest(...args),
  promotePrimaryHandoff: (...args) =>
    primaryHandoff.promotePrimaryHandoff(...args),
  readPrimaryHandoffClaim: (...args) =>
    primaryHandoff.readPrimaryHandoffClaim(...args),
  runPrimaryHandoffExclusive: (...args) =>
    primaryHandoff.runPrimaryHandoffExclusive(...args),
  agentSendAcceptanceReceipt: (...args) =>
    coreChatMessageCommandAdapter.agentSendAcceptanceReceipt(...args),
  reportAgentSendAccepted: (...args) =>
    coreChatMessageCommandAdapter.reportAgentSendAccepted(...args),
  withLegacyChatMessageCommand: (...args) =>
    coreChatMessageCommandAdapter.withLegacyChatMessageCommand(...args),
  agentChatAddress: (...args) => agentChatAddress.agentChatAddress(...args),
  automationInfoMessageId: (...args) =>
    automationInfoMessage.automationInfoMessageId(...args),
  buildAutomationInfoMessage: (...args) =>
    automationInfoMessage.buildAutomationInfoMessage(...args),
  isAutomationRunInput: (...args) =>
    automationRunSource.isAutomationRunInput(...args),
  isWorkflowAuthorLookupUnavailable: (...args) =>
    senderContext.isWorkflowAuthorLookupUnavailable(...args),
  revalidateAgentSteeringActor: (...args) =>
    senderContext.revalidateAgentSteeringActor(...args),
  guardBotEntry: (...args) => botEntryGuard.guardBotEntry(...args),
  recordBotChatSteeredInput: (...args) =>
    memorySession.recordBotChatSteeredInput(...args),
  isBotPrimaryScopeTask: (...args) =>
    primaryChat.isBotPrimaryScopeTask(...args),
  resolveBotPrimaryAddress: (...args) =>
    primaryChat.resolveBotPrimaryAddress(...args),
  ensureBotRegistryLoaded: (...args) =>
    registry.ensureBotRegistryLoaded(...args),
  requireBotWorkspace: (...args) => registry.requireBotWorkspace(...args),
  readBotEntries: (...args) => target.readBotEntries(...args),
  requireBotAccess: (...args) => target.requireBotAccess(...args),
};

installMessagingPort(messagingPort);
