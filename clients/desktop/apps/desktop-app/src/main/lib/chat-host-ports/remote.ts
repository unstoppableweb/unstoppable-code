import {
  installRemotePort,
  type RemotePort,
} from '@canopy/core-runtime/node/chat/host/remote';
import * as chatTurnEffects from '@canopy/core-runtime/node/chat/state/services/chat-turn-effects';
import * as remoteChatSettings from '../remote-chat-settings';
import * as remoteTurnInput from '../remote-turn-input';

export const remotePort: RemotePort = {
  autoMovesStartingChat: (...args) =>
    remoteChatSettings.autoMovesStartingChat(...args),
  chatTabHasStarted: (...args) => remoteChatSettings.chatTabHasStarted(...args),
  remoteAutoTurnOnRefusal: (...args) =>
    remoteChatSettings.remoteAutoTurnOnRefusal(...args),
  remoteModesRefusal: (...args) =>
    remoteChatSettings.remoteModesRefusal(...args),
  remotePlanApprovalRefusal: (...args) =>
    remoteChatSettings.remotePlanApprovalRefusal(...args),
  remoteAnswerTurn: (...args) => remoteTurnInput.remoteAnswerTurn(...args),
  applyTurnEffects: (...args) => chatTurnEffects.applyTurnEffects(...args),
  projectTurnRuntime: (...args) => chatTurnEffects.projectTurnRuntime(...args),
  snapshotTimerRows: (...args) => chatTurnEffects.snapshotTimerRows(...args),
};

installRemotePort(remotePort);
