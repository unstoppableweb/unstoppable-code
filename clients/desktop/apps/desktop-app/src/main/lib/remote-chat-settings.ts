import {
  getProviderForModel,
  type ChatTabSettingsPatch,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  chatTabConversationStarted,
  modesRefusal,
  planApprovalRefusal,
  type RemoteSettingsModelFacts,
} from '@canopy/core-runtime/node/chat/host/remote/settings-rules';

export {
  REMOTE_PLAN_APPROVAL_REFUSAL,
  REMOTE_SPEED_PROVIDER_REFUSAL,
  REMOTE_TERMINAL_MODES_REFUSAL,
} from '@canopy/core-runtime/node/chat/host/remote/settings-rules';

const MODEL_FACTS: RemoteSettingsModelFacts = {
  providerForModel: getProviderForModel,
};

export function chatTabHasStarted(tab: PersistedChatTab): boolean {
  return chatTabConversationStarted(tab);
}

export const REMOTE_SEND_PROVIDER_REFUSAL =
  'This model would move this chat to another provider. Change the model on that computer, or start a new chat.';

export const REMOTE_SEND_READ_REFUSAL =
  "That computer couldn't read this chat to check the send. Try again.";

export { REMOTE_READ_ONLY_CHAT_REFUSAL } from '@canopy/core-runtime/node/chat/host/remote/refusals';

export function remotePlanApprovalRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
): string | null {
  return planApprovalRefusal(tab, patch);
}

export function remoteModesRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
  terminalRuns: boolean,
): string | null {
  return modesRefusal(tab, patch, terminalRuns, MODEL_FACTS);
}
