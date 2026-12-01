import { useCallback, useMemo, useRef, useState } from 'react';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type { ModelAccessRecoveryInteraction } from '@canopy/ui-app';

/**
 * The text to resend when the failed row `messageId` is the chat's last
 * message: the last user message before it. `null` when the row is history
 * or no prior user text exists, which makes the notice read-only.
 *
 * `computeUsageLimitResumePrompt` is desktop-only, so the Portal resends the
 * prior user message's text; attachments are not re-sent (CAN-4716).
 */
export function modelAccessResendText(
  messages: readonly RemoteControlChatMessage[],
  messageId: string,
): string | null {
  const last = messages[messages.length - 1];
  if (!last || last.messageId !== messageId) return null;
  for (let index = messages.length - 2; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = message.text.trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

/**
 * Host behaviour for the Codex account model notice in a paired worktree
 * chat: switch to the fallback model, then resend the failed turn. When the
 * model change is refused, the existing model-change error surfaces and
 * nothing is sent.
 */
export function useRemoteControlModelAccessRecoveryInteraction({
  messages,
  turnActive,
  disabled,
  onSelectModel,
  onResend,
}: {
  messages: readonly RemoteControlChatMessage[];
  turnActive: boolean;
  disabled: boolean;
  onSelectModel: (model: string) => Promise<boolean>;
  onResend: (text: string) => Promise<void>;
}): ModelAccessRecoveryInteraction | null {
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const onUseFallback = useCallback(
    async (messageId: string, fallbackModel: string): Promise<void> => {
      if (busyRef.current || turnActive) return;
      const text = modelAccessResendText(messages, messageId);
      if (text === null) return;
      busyRef.current = true;
      setBusyMessageId(messageId);
      try {
        if (!(await onSelectModel(fallbackModel))) return;
        await onResend(text);
      } catch {
        // The send path surfaces its own failure in the transcript.
      } finally {
        busyRef.current = false;
        setBusyMessageId(null);
      }
    },
    [messages, onResend, onSelectModel, turnActive],
  );
  return useMemo(() => {
    if (disabled) return null;
    return {
      canAct: (messageId: string): boolean =>
        busyMessageId === null &&
        !turnActive &&
        modelAccessResendText(messages, messageId) !== null,
      busyMessageId,
      onUseFallback,
    };
  }, [busyMessageId, disabled, messages, onUseFallback, turnActive]);
}
