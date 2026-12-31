import {
  getProviderForModel,
  inferLegacyExecutionHarness,
  type ChatTabSettingsPatch,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CodexSpeedUnsupportedError,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import { assertAutoRoutingCodexSpeed } from '@canopy/core-runtime/node/agent/providers/codex';

/*
 * What another device's controller may change in a chat's settings here
 * (CAN-7868), for every controller kind: a hosted controller, this
 * computer's own windows on another device and the main window of a paired
 * computer.
 */

/** Whether a chat has a conversation a provider was seeded with. */
export function chatTabHasStarted(tab: PersistedChatTab): boolean {
  return (
    (tab.transcript?.messageCount ??
      tab.transcript?.committedMessageCount ??
      tab.messages.length) > 0
  );
}

/**
 * Harnesses, and the providers on them, Auto keeps a started chat on: it
 * routes within them. Ollama runs on Codex's harness but has no Auto
 * candidate there, so Auto would move it to a hosted Codex model.
 */
const AUTO_KEEPS_HARNESS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'opencode',
]);

export const REMOTE_AUTO_PROVIDER_REFUSAL =
  'Auto would move this chat to another provider. Turn on Auto on that computer, or start a new chat.';

/** Another device's send naming a model that would move the chat (CAN-8169). */
export const REMOTE_SEND_PROVIDER_REFUSAL =
  'This model would move this chat to another provider. Change the model on that computer, or start a new chat.';

/** Another device's send to a chat this computer can't read (CAN-8210). */
export const REMOTE_SEND_READ_REFUSAL =
  "That computer couldn't read this chat to check the send. Try again.";

/**
 * Why a remote caller may not turn on Auto for this chat, or null. Auto
 * routes a started Claude, Codex or OpenCode chat within its harness, but a
 * started chat on any other harness or provider (Cursor, Copilot, Ollama on
 * Codex's harness) to Claude or Codex, seeding that provider with the
 * transcript. The person can choose that on
 * this computer; a remote Auto never moves the chat unasked.
 */
export function remoteAutoTurnOnRefusal(
  tab: PersistedChatTab | undefined,
): string | null {
  if (tab === undefined || !chatTabHasStarted(tab)) return null;
  return autoMovesStartedChat(tab) ? REMOTE_AUTO_PROVIDER_REFUSAL : null;
}

/**
 * Whether the commit that starts this chat must turn its Auto off
 * (CAN-8186). Auto saved while the chat had no conversation, such as
 * another device's, landing after a send passed its checks, never moves the
 * chat that send starts to another provider with its transcript.
 */
export function autoMovesStartingChat(tab: PersistedChatTab): boolean {
  return tab.modelSelectionMode === 'auto' && autoMovesStartedChat(tab);
}

function autoMovesStartedChat(tab: PersistedChatTab): boolean {
  const harness =
    tab.executionHarness ??
    inferLegacyExecutionHarness({
      model: tab.model,
      providerType: tab.providerType,
      hasStarted: true,
    });
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  return !(
    harness !== undefined &&
    AUTO_KEEPS_HARNESS.has(harness) &&
    (provider === undefined || AUTO_KEEPS_HARNESS.has(provider))
  );
}

export const REMOTE_SPEED_PROVIDER_REFUSAL =
  'Speed applies only to Codex chats. Change the model on that computer first.';

export const REMOTE_PLAN_APPROVAL_REFUSAL =
  'Approve this plan on the computer running the chat.';

export { REMOTE_READ_ONLY_CHAT_REFUSAL } from '@canopy/core-runtime/node/chat/host/remote/refusals';

/**
 * A remote controller's approving resolution is refused for a plan that
 * can't take it (CAN-8569): an OpenCode plan approves through its own atomic
 * send, and a Cursor plan can't consume its proposal on approval. Every other
 * plan resolves as it did, and dismissals pass. A read-only chat's refusal
 * covers every remote resolution, in the chat state service (CAN-8726).
 */
export function remotePlanApprovalRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
): string | null {
  if (patch.trackedPlanReviewStatus !== 'approved') return null;
  const source = tab.pendingPlanExit?.source;
  return source === 'opencode' || source === 'cursor'
    ? REMOTE_PLAN_APPROVAL_REFUSAL
    : null;
}

export const REMOTE_TERMINAL_MODES_REFUSAL =
  'This chat runs in a terminal on the other computer. Change it there.';

/**
 * Why another device may not make this thinking or speed change, or null
 * (CAN-8142), decided on the tab the patch commits to: either one for a chat
 * whose Claude terminal has a live process, which takes them only by
 * relaunching, a speed for a chat not on Codex, or one Auto routing can't
 * honor on a chat in Auto. A thinking level the
 * chat's route doesn't support is clamped at turn time, as for this
 * computer's own setters. A value the chat already has is no change and is
 * never refused.
 */
export function remoteModesRefusal(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
  terminalRuns: boolean,
): string | null {
  const config = patch.modelConfig ?? undefined;
  const speed = readCodexSpeedRecord(config);
  // The effective level on both sides: an older chat, and a separate Remote
  // Control window's patch, keep it outside modelConfig, as the terminal
  // reads either.
  const level = config?.thinkingLevel ?? patch.thinkingLevel ?? undefined;
  const changesSpeed =
    speed !== undefined &&
    speed !== readCodexSpeedRecord(tab.modelConfig, tab.codexFastModeEnabled);
  const changesThinking =
    level !== undefined &&
    level !== (tab.modelConfig?.thinkingLevel ?? tab.thinkingLevel);
  if (terminalRuns && (changesSpeed || changesThinking))
    return REMOTE_TERMINAL_MODES_REFUSAL;
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  if (changesSpeed && provider !== 'codex')
    return REMOTE_SPEED_PROVIDER_REFUSAL;
  // Auto routing can't honor every speed (Ultra fast needs a chosen model),
  // so a chat in Auto refuses what its next send would.
  if (changesSpeed && tab.modelSelectionMode === 'auto') {
    try {
      assertAutoRoutingCodexSpeed(speed);
    } catch (error) {
      if (error instanceof CodexSpeedUnsupportedError) return error.message;
      throw error;
    }
  }
  return null;
}
