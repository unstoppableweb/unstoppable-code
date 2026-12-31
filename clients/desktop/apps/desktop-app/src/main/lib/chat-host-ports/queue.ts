import {
  installQueuePort,
  type QueuePort,
} from '@canopy/core-runtime/node/chat/host/queue';
import * as activeChatInput from '../../services/active-chat-input';
import * as chatInputDelivery from '@canopy/desktop-shared/chat-input-delivery';
import * as chatInputDeliveryCoordinator from '../../services/chat-input-delivery-coordinator';
import * as chatQueueService from '../../services/chat-queue-service';
import * as chatSendAdmission from '../../services/chat-send-admission';
import * as chatService from '../../services/chat-service';
import * as terminalInput from '../../agent-messaging/terminal-input';

export const queuePort: QueuePort = {
  detachInputDelivery: (...args) =>
    chatInputDelivery.detachInputDelivery(...args),
  inputSettingsKey: (...args) => chatInputDelivery.inputSettingsKey(...args),
  validOrdinaryContinuation: (...args) =>
    chatInputDelivery.validOrdinaryContinuation(...args),
  observeTerminalInputDelivery: (...args) =>
    terminalInput.observeTerminalInputDelivery(...args),
  retainedTerminalAgentInput: (...args) =>
    terminalInput.retainedTerminalAgentInput(...args),
  retainedTerminalInput: (...args) =>
    terminalInput.retainedTerminalInput(...args),
  settleTerminalAgentImports: (...args) =>
    terminalInput.settleTerminalAgentImports(...args),
  checkWatcherDeliveryIngress: (...args) =>
    activeChatInput.checkWatcherDeliveryIngress(...args),
  getChatQueueService: (...args) =>
    chatQueueService.getChatQueueService(...args),
  chatSendAdmissionCheck: (...args) =>
    chatSendAdmission.chatSendAdmissionCheck(...args),
  assertWorktreeChatSendNotSplitLocked: (...args) =>
    chatService.assertWorktreeChatSendNotSplitLocked(...args),
  inputRequestMatchesNonApprovalSettings: (...args) =>
    chatInputDelivery.inputRequestMatchesNonApprovalSettings(...args),
  inputRequestMatchesSettings: (...args) =>
    chatInputDelivery.inputRequestMatchesSettings(...args),
  inputSettingsKeyMatchesNonApproval: (...args) =>
    chatInputDelivery.inputSettingsKeyMatchesNonApproval(...args),
  isHostOnlyInputRequest: (...args) =>
    chatInputDelivery.isHostOnlyInputRequest(...args),
  isInputLedger: (value): value is chatInputDelivery.InputLedger =>
    chatInputDelivery.isInputLedger(value),
  dispatchHostQueuedWorktreeChatMessage: (...args) =>
    chatService.dispatchHostQueuedWorktreeChatMessage(...args),
  emitHostQueueForcedCancellation: (...args) =>
    chatService.emitHostQueueForcedCancellation(...args),
  ChatInputDeliveryCoordinator:
    chatInputDeliveryCoordinator.ChatInputDeliveryCoordinator,
};

installQueuePort(queuePort);
