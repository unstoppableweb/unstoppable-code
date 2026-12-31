import { useMemo, useState, type JSX } from 'react';
import {
  copilotServiceRefusal,
  type CopilotServiceRefusalText,
} from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { isCurrentFailureNotice } from '@canopy/agent-transcript';
import { composerRefusalNotice } from '@canopy/ui-app/composer-recovery';
import {
  ChatAppNote,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import {
  useCopilotRefusalRepair,
  type CopilotRefusalRepair,
} from '@/hooks/useCopilotRefusalRepair';
import { useChatTabRenderState } from '@/stores/chatStore';
import { useChatHere } from './resolve-chat-target';

function RepairButton({
  action,
}: {
  readonly action: NonNullable<CopilotRefusalRepair['action']>;
}): JSX.Element {
  return (
    <NoticeButton
      variant="primary"
      data-testid="copilot-refusal-repair"
      disabled={action.busy}
      onClick={action.run}
    >
      {action.label}
    </NoticeButton>
  );
}

function RepairableTurnRefusal({
  refusal,
  onSettled,
}: {
  readonly refusal: CopilotServiceRefusalText;
  readonly onSettled: () => void;
}): JSX.Element {
  const { message, action, dialog } = useCopilotRefusalRepair(
    refusal,
    onSettled,
  );
  return (
    <>
      <Notice
        errorSource="chat-copilot-refused"
        intent="destructive"
        role="none"
        data-chat-notice=""
        data-testid="chat-copilot-refused"
        actions={action ? <RepairButton action={action} /> : undefined}
      >
        {message}
      </Notice>
      {dialog}
    </>
  );
}

export function CopilotTurnRefusalNotice({
  refusal: given,
  sourceText,
  originChatTabId,
}: {
  readonly refusal: CopilotServiceRefusalText;
  readonly sourceText: string;
  readonly originChatTabId?: string;
}): JSX.Element {
  const { message, repair } = given;
  const refusal = useMemo(() => ({ message, repair }), [message, repair]);
  const [settled, setSettled] = useState(false);
  const { target } = useChatHere(originChatTabId);
  const isLatestFailure = useChatTabRenderState(target, ({ tab }) =>
    target
      ? isCurrentFailureNotice(tab?.messages ?? [], sourceText, undefined)
      : false,
  );
  return isLatestFailure && !settled ? (
    <RepairableTurnRefusal
      refusal={refusal}
      onSettled={(): void => setSettled(true)}
    />
  ) : (
    <ChatAppNote text={message} />
  );
}

export function SendRefusalNotice({
  reason,
  repairable,
  onDismiss,
}: {
  readonly reason: string;
  readonly repairable: boolean;
  readonly onDismiss: () => void;
}): JSX.Element {
  const refusal = useMemo(
    () => (repairable ? copilotServiceRefusal(undefined, reason) : undefined),
    [reason, repairable],
  );
  const { message, action, dialog } = useCopilotRefusalRepair(
    refusal,
    onDismiss,
  );
  return (
    <>
      <Notice
        errorSource="chat-input-send-refused"
        composerRank="send-refused"
        intent="destructive"
        data-testid="chat-input-send-refused"
        onDismiss={onDismiss}
        dismissLabel="Dismiss"
        actions={action ? <RepairButton action={action} /> : undefined}
      >
        {composerRefusalNotice(message ?? reason)}
      </Notice>
      {dialog}
    </>
  );
}
