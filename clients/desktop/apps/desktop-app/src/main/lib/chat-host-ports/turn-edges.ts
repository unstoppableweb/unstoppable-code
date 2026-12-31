import {
  installTurnEdgesPort,
  type TurnEdgesPort,
} from '@canopy/core-runtime/node/chat/host/turn-edges';
import * as activePlanInstruction from '../active-plan-instruction';
import * as agentAttachments from '../agent-attachments';
import * as aiCreditsRouting from '../../agents/ai-credits-routing';
import * as applyError from '../../model-routing/apply-error';
import * as authPreflightError from '../auth-preflight-error';
import * as chatClaudeConfigDir from '../chat-claude-config-dir';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import * as chatInputDeliveryDiagnostics from '../chat-input-delivery-diagnostics';
import * as chatSubmittedMessage from '../chat-submitted-message';
import * as chatTurnApprovalAuthority from '../chat-turn-approval-authority';
import * as chatTurnBindingSlots from '../../services/chat-turn-binding-slots';
import * as chatTurnPhase from '../../services/chat-turn-phase';
import * as deliveryHistory from '@canopy/core-runtime/node/agent/providers/codex';
import * as inProgressError from '../../model-routing/in-progress-error';
import * as sessionPort from '@canopy/core-runtime/node/agent/session';
import * as modelGatewayRefusal from '../model-gateway-refusal';
import * as modelPolicyState from '../model-policy-state';
import * as ownerPolicy from '../../project-discovery/owner-policy';
import * as pluginDefaultsRevision from '../../plugins/plugin-defaults-revision';
import * as providerTurnEvidence from '@canopy/desktop-shared/node/agent/provider-turn-evidence';
import * as runtimeState from '../../project-discovery/runtime-state';
import * as sessionEventRouter from '@canopy/desktop-shared/node/agent/session/session-event-router';
import * as turnSessionReuse from '../turn-session-reuse';
import * as watcherDeliveryAuthority from '../../services/watcher-delivery-authority';
import * as workOwner from '../../agents/work-owner';
import * as worktreeChatTurn from '../worktree-chat-turn';

export const turnEdgesPort: TurnEdgesPort = {
  getAiCreditsRoutingContext: (...args) =>
    aiCreditsRouting.getAiCreditsRoutingContext(...args),
  readClaudeDeliveryHistory: (...args) =>
    claudeRuntime().readClaudeDeliveryHistory(...args),
  claimDelegationDelivery: (...args) =>
    sessionPort.claimDelegationDelivery(...args),
  isDelegationDeliveryActive: (...args) =>
    sessionPort.isDelegationDeliveryActive(...args),
  releaseDelegationDelivery: (...args) =>
    sessionPort.releaseDelegationDelivery(...args),
  retireDelegationDelivery: (...args) =>
    sessionPort.retireDelegationDelivery(...args),
  getCodexTurnEvidence: (...args) =>
    providerTurnEvidence.getCodexTurnEvidence(...args),
  observeCodexTurnTerminal: (...args) =>
    providerTurnEvidence.observeCodexTurnTerminal(...args),
  drainCurrentSessionEvents: (...args) =>
    sessionEventRouter.drainCurrentSessionEvents(...args),
  buildChatSessionKey: (...args) => sessionPort.buildChatSessionKey(...args),
  subscribeSteeringEligibility: (...args) =>
    sessionPort.subscribeSteeringEligibility(...args),
  resolveAiCreditsScopeOwner: (...args) =>
    workOwner.resolveAiCreditsScopeOwner(...args),
  readCodexDeliveryHistory: (...args) =>
    deliveryHistory.readCodexDeliveryHistory(...args),
  resolveActivePlanSystemInstruction: (...args) =>
    activePlanInstruction.resolveActivePlanSystemInstruction(...args),
  withActivePlanInstruction: (...args) =>
    activePlanInstruction.withActivePlanInstruction(...args),
  resolveAgentAttachmentsDir: (...args) =>
    agentAttachments.resolveAgentAttachmentsDir(...args),
  isTurnAuthPreflightRefusal: (...args) =>
    authPreflightError.isTurnAuthPreflightRefusal(...args),
  chatClaudeConfigDir: (...args) =>
    chatClaudeConfigDir.chatClaudeConfigDir(...args),
  chatInputOrigin: (...args) =>
    chatInputDeliveryDiagnostics.chatInputOrigin(...args),
  recordChatInputDeliveryOutcome: (...args) =>
    chatInputDeliveryDiagnostics.recordChatInputDeliveryOutcome(...args),
  unknownDeliveryOutcome: (...args) =>
    chatInputDeliveryDiagnostics.unknownDeliveryOutcome(...args),
  buildSubmittedMessageText: (...args) =>
    chatSubmittedMessage.buildSubmittedMessageText(...args),
  readSteeringApproval: (...args) =>
    chatTurnApprovalAuthority.readSteeringApproval(...args),
  steeringTurnApproval: (...args) =>
    chatTurnApprovalAuthority.steeringTurnApproval(...args),
  isModelGatewayRefusal: (
    error,
  ): error is modelGatewayRefusal.ModelGatewayRefusedError =>
    modelGatewayRefusal.isModelGatewayRefusal(error),
  isModelBlockedByStoredPolicy: (...args) =>
    modelPolicyState.isModelBlockedByStoredPolicy(...args),
  applyLiveSessionSettings: (...args) =>
    turnSessionReuse.applyLiveSessionSettings(...args),
  decideTurnSessionReuse: (...args) =>
    turnSessionReuse.decideTurnSessionReuse(...args),
  holdsForBackgroundWork: (...args) =>
    turnSessionReuse.holdsForBackgroundWork(...args),
  isTurnHeldForBackgroundWorkError: (
    error,
  ): error is turnSessionReuse.TurnHeldForBackgroundWorkError =>
    turnSessionReuse.isTurnHeldForBackgroundWorkError(error),
  liveSettingsKeepRestrictions: (...args) =>
    turnSessionReuse.liveSettingsKeepRestrictions(...args),
  settingsHeldChanges: (...args) =>
    turnSessionReuse.settingsHeldChanges(...args),
  clearActiveTurnUserMessageId: (...args) =>
    worktreeChatTurn.clearActiveTurnUserMessageId(...args),
  isAutoModelRoutingApplyError: (
    error,
  ): error is applyError.AutoModelRoutingApplyError =>
    applyError.isAutoModelRoutingApplyError(error),
  isAutoModelRoutingInProgressError: (
    error,
  ): error is inProgressError.AutoModelRoutingInProgressError =>
    inProgressError.isAutoModelRoutingInProgressError(error),
  getInheritedPluginDefaultsRevision: (...args) =>
    pluginDefaultsRevision.getInheritedPluginDefaultsRevision(...args),
  requireAuthorizedProject: (...args) =>
    ownerPolicy.requireAuthorizedProject(...args),
  runtimeStateFromEvidence: (...args) =>
    runtimeState.runtimeStateFromEvidence(...args),
  isCurrentTurnBindingFull: (...args) =>
    chatTurnBindingSlots.isCurrentTurnBindingFull(...args),
  releaseTurnBindingSlot: (...args) =>
    chatTurnBindingSlots.releaseTurnBindingSlot(...args),
  reserveTurnBindingSlot: (...args) =>
    chatTurnBindingSlots.reserveTurnBindingSlot(...args),
  canRecoverCodexTurn: (...args) => chatTurnPhase.canRecoverCodexTurn(...args),
  evaluateTurnAdmission: (...args) =>
    chatTurnPhase.evaluateTurnAdmission(...args),
  readChatTurnPhase: (...args) => chatTurnPhase.readChatTurnPhase(...args),
  watcherDeliveryAuthorityGeneration: (...args) =>
    watcherDeliveryAuthority.watcherDeliveryAuthorityGeneration(...args),
};

installTurnEdgesPort(turnEdgesPort);
