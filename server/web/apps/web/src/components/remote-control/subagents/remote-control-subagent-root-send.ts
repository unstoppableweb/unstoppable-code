/** Subagent-composer delivery to the root chat for the Portal (D23). */
import {
  getPanelInstanceKey,
  findPanelByInstanceKey,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import type {
  SubagentCommandResult,
  SubagentSendRecipient,
} from '@canopy/ui-app/subagents';
import { buildChatSendPayload } from '../remote-control-chat-selectors';
import type { RemoteControlPanelProps } from '../remote-control-panel-stub';
import type { ChatSelectionChangeHandler } from '../chat-selection-change';
import { revealRemoteControlPanelLocation } from '../panels/remote-control-panel-activation';

export type RemoteControlSendCommand = NonNullable<
  RemoteControlPanelProps['onSendCommand']
>;

const EMPTY_MESSAGE_ERROR = 'Enter a message to send.';
const SEND_FAILURE_FALLBACK = "Couldn't send the message.";
const UNSUPPORTED_RECIPIENT_ERROR =
  "Messaging a parent subagent isn't available on the web yet.";

/**
 * Builds the shared composer's `onSendToRecipient` for one subagent chat.
 * Root recipient: sends through the ordinary `portal.chat.send` command and
 * activates the root chat after acceptance. Other recipients are unsupported.
 */
export function createRemoteControlSubagentRecipientSender(input: {
  readonly onSendCommand: RemoteControlSendCommand;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly rootChatId: string;
  readonly onActivateRootChat: () => void;
}): (
  recipient: SubagentSendRecipient,
  text: string,
) => Promise<SubagentCommandResult> {
  return async (
    recipient: SubagentSendRecipient,
    text: string,
  ): Promise<SubagentCommandResult> => {
    if (recipient.kind !== 'root' || recipient.id !== input.rootChatId) {
      return { ok: false, error: UNSUPPORTED_RECIPIENT_ERROR };
    }

    const trimmedText = text.trim();
    if (trimmedText.length === 0) {
      return { ok: false, error: EMPTY_MESSAGE_ERROR };
    }

    try {
      const result = await input.onSendCommand({
        type: 'portal.chat.send',
        target: {
          workspaceLocalId: input.workspaceLocalId,
          worktreeLocalId: input.worktreeLocalId,
        },
        payload: buildChatSendPayload({
          workspaceLocalId: input.workspaceLocalId,
          worktreeLocalId: input.worktreeLocalId,
          selectedChatId: input.rootChatId,
          text: trimmedText,
          // Unique per send: two sends in one millisecond must not share
          // the desktop's durable message id.
          userMessageId: `msg-${globalThis.crypto.randomUUID()}`,
        }),
      });
      if (result.ok === false || result.error !== undefined) {
        return {
          ok: false,
          error: result.error?.trim() || SEND_FAILURE_FALLBACK,
        };
      }
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message.trim() : SEND_FAILURE_FALLBACK;
      return {
        ok: false,
        error: message.length > 0 ? message : SEND_FAILURE_FALLBACK,
      };
    }

    input.onActivateRootChat();
    return { ok: true };
  };
}

/**
 * Reveals the root chat's bound panel in the worktree layout and reports the
 * user-initiated selection to the shell.
 */
export function activateRemoteControlRootChatPanel(input: {
  readonly worktreeKey: string;
  readonly rootChatId: string;
  readonly onSelectedChatIdChange?: ChatSelectionChangeHandler;
}): void {
  const location = findPanelByInstanceKey(
    input.worktreeKey,
    getPanelInstanceKey({
      kind: 'chat',
      instance: { chatTabId: input.rootChatId },
    }),
  );
  if (location !== null) {
    revealRemoteControlPanelLocation(location);
    usePanelLayoutStore
      .getState()
      .focusGroup(location.layoutKey, location.groupId);
  }
  input.onSelectedChatIdChange?.(input.rootChatId);
}
