import type { JSX } from 'react';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { workflowBrowserBoardChat } from '@canopy/protocol/bots/workflow-browser-chat';
import { BotApprovalWaitingStrip } from '@/components/chat/BotApprovalWaitingStrip';
import type { ChatMessage } from '@/stores/chatStore';

const NO_MESSAGES: readonly ChatMessage[] = [];

export function WorkflowUploadApprovals({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  if (
    worktreeId !== BOT_PRIMARY_SCOPE_ID ||
    botIdForProjectId(projectId) === null
  )
    return null;
  return (
    <div className="mx-auto w-full max-w-[var(--chat-reading-width)] chat-width-transition shrink-0 px-4 empty:hidden">
      <BotApprovalWaitingStrip
        chat={workflowBrowserBoardChat(projectId)}
        messages={NO_MESSAGES}
      />
    </div>
  );
}
