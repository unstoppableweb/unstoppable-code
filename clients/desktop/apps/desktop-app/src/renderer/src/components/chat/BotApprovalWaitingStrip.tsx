import { memo, useEffect, useMemo, type JSX } from 'react';
import {
  readBotApprovalRefusalOutput,
  type BotApprovalChat,
} from '@canopy/desktop-shared/lib/bot-approvals';
import { isAppAdvisorToolName } from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  setBotApprovalAnchors,
  useBotApprovalChatRows,
  useBotApprovalRowsController,
} from '@/lib/bots/bot-approval-rows';
import type { ChatMessage } from '@/stores/chatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { BotApprovalRowLine } from './BotApprovalRowLine';
import { useBotApprovalRowsEnabled } from './bot-approval-rows';

interface MessageScan {
  readonly calls: readonly (readonly [toolUseId: string, toolName: string])[];
  readonly refusals: readonly (readonly [
    toolUseId: string,
    approvalId: string,
  ])[];
}

const scans = new WeakMap<ChatMessage, MessageScan>();

function scanMessage(message: ChatMessage): MessageScan {
  const cached = scans.get(message);
  if (cached) return cached;
  const calls: [string, string][] = [];
  const refusals: [string, string][] = [];
  for (const block of message.blocks) {
    if (block.type === 'tool_use')
      calls.push([block.toolUseId, block.toolName]);
    else if (block.type === 'tool_result') {
      const approvalId = readBotApprovalRefusalOutput(block);
      if (approvalId !== null) refusals.push([block.toolUseId, approvalId]);
    }
  }
  const scan = { calls, refusals };
  scans.set(message, scan);
  return scan;
}

function chatAnchors(
  messages: readonly ChatMessage[],
): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const message of messages)
    for (const [toolUseId, toolName] of scanMessage(message).calls)
      names.set(toolUseId, toolName);
  const anchors = new Map<string, string>();
  for (const message of messages) {
    for (const [toolUseId, approvalId] of scanMessage(message).refusals) {
      if (anchors.has(approvalId)) continue;
      const toolName = names.get(toolUseId);
      if (toolName !== undefined && isAppAdvisorToolName(toolName))
        anchors.set(approvalId, toolUseId);
    }
  }
  return anchors;
}

const STRIP_LABEL = 'Waiting for you';

export const BotApprovalWaitingStrip = memo(function BotApprovalWaitingStrip({
  chat,
  messages,
}: {
  chat: BotApprovalChat;
  messages: readonly ChatMessage[];
}): JSX.Element | null {
  const enabled =
    useBotApprovalRowsEnabled() &&
    window.api.remoteControl.getContext().mode === 'local';
  const accountEpoch = useWorkspaceContextStore((store) => store.accountEpoch);
  const organizationId = useWorkspaceContextStore((store) =>
    store.state.context.kind === 'organization'
      ? store.state.context.organizationId
      : null,
  );
  useBotApprovalRowsController(
    enabled ? chat : null,
    `${organizationId ?? ''}\n${accountEpoch}`,
  );
  const anchors = useMemo(
    () => (enabled ? chatAnchors(messages) : null),
    [enabled, messages],
  );
  const chatId = chat.chatId;
  useEffect(() => {
    if (anchors !== null) setBotApprovalAnchors(chatId, anchors);
  }, [anchors, chatId]);
  const rows = useBotApprovalChatRows(enabled ? chatId : undefined);
  const unanchored = useMemo(
    () =>
      rows.views.rows.filter(
        (view) =>
          !rows.anchors.has(view.approvalId) &&
          (view.state === 'pending' || rows.answeredHere.has(view.approvalId)),
      ),
    [rows],
  );
  if (!enabled || unanchored.length === 0) return null;
  return (
    <section
      aria-label={STRIP_LABEL}
      data-testid="bot-approval-waiting-strip"
      className="flex flex-col gap-2 py-2"
    >
      {unanchored.map((view) => (
        <BotApprovalRowLine key={view.approvalId} chatId={chatId} view={view} />
      ))}
    </section>
  );
});
