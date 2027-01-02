import type {
  CoreChatCopilotTurn,
  CoreChatCopilotTurnReason,
} from '@canopy/protocol/canopy-core';
import { COPILOT_SIGN_IN_IN_APP_REFUSAL } from '@canopy/protocol/remote-control/harness-setup';

const MESSAGES: Readonly<Record<CoreChatCopilotTurnReason, string>> = {
  surface_not_served:
    "Copilot can't be used in this chat yet, so nothing was sent. Choose another model, then send again.",
  other_payer:
    'Copilot can only use your personal account, and this chat is set to another one or to AI Credits. Nothing was sent. Change what pays for this chat or choose another model, then send again.',
  signed_out:
    "Copilot isn't connected, so nothing was sent. Connect Copilot in Settings, then send again.",
  sign_in_expired:
    'Your Copilot login expired, so nothing was sent. Reconnect Copilot in Settings, then send again.',
  sign_in_pending:
    'Copilot account setup is in progress, so nothing was sent. Send again when it finishes.',
  sign_in_in_app: COPILOT_SIGN_IN_IN_APP_REFUSAL,
  sign_in_unread:
    "Your Copilot sign-in couldn't be read just now, so nothing was sent. Send again. If it keeps failing, reconnect Copilot in Settings.",
  agent_not_installed:
    "Copilot isn't installed on this computer, so nothing was sent. Connect Copilot in Settings, then send again.",
  runner_not_ready:
    "The background service isn't ready to run Copilot, so nothing was sent. Send again. If it keeps failing, update and restart the app, or choose another model.",
};

const NOT_FIXED_BY_SIGN_IN = ['surface_not_served', 'other_payer'] as const;

export function copilotTurnUnavailableMessage(
  turn: CoreChatCopilotTurn | undefined,
): string {
  const reasons = turn?.kind === 'unavailable' ? turn.reasons : [];
  const reason =
    NOT_FIXED_BY_SIGN_IN.find((lasting) => reasons.includes(lasting)) ??
    reasons[0] ??
    'runner_not_ready';
  return MESSAGES[reason];
}
