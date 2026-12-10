/**
 * The handoff a legacy Orchestrator task gives the Bot it migrates into
 * (CAN-9530): a summary of the task's most recently used chat, written by
 * the handoff summary model from the stored transcript. Writing it is a read
 * with no side effect; main journals the text, and once main is done the
 * text waits in the Bot's Primary as a draft the person sends (CAN-9556).
 */
import { latestTaskChatId } from '@canopy/desktop-shared/lib/bot-proposals';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { appendDraftText } from '@canopy/ui-rich/editor/append-draft-text';
import { postChatDraftText } from '@/lib/chatDraftInbox';
import { chatDraftFits } from '@/lib/chatDraftStorage';

export type LegacyTaskHandoff =
  | {
      readonly ok: true;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'no_conversation'
        | 'handoff_model_unavailable'
        | 'handoff_failed'
        | 'handoff_too_long';
    };

const HANDOFF_OPENING = 'This Bot takes over the Orchestrator task “';
const HANDOFF_TITLE_END = '”. Continue from this handoff:\n\n';

/** The handoff draft: what the Bot takes over, then the summary. */
function legacyTaskHandoffPrompt(taskTitle: string, summary: string): string {
  return `${HANDOFF_OPENING}${taskTitle}${HANDOFF_TITLE_END}${summary.trim()}`;
}

/**
 * The task title a handoff this module wrote names, or null for any other
 * text: a journaled migration whose task row is gone still names its task
 * (CAN-9556 Rule P).
 */
export function legacyTaskTitleOf(handoffText: string): string | null {
  if (!handoffText.startsWith(HANDOFF_OPENING)) return null;
  const end = handoffText.indexOf(HANDOFF_TITLE_END, HANDOFF_OPENING.length);
  return end === -1 ? null : handoffText.slice(HANDOFF_OPENING.length, end);
}

/**
 * The handoff of a task's latest chat, for the Bot's Primary draft. One that
 * even an empty draft cannot hold is refused here, before any call, so a
 * migration never starts with a handoff it cannot deliver (CAN-9556 Rule A).
 */
export async function writeLegacyTaskHandoff(task: {
  readonly id: string;
  readonly title: string;
}): Promise<LegacyTaskHandoff> {
  const { tabs } = await window.api.chat.loadTabs({
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId: task.id,
  });
  const chatId = latestTaskChatId(tabs);
  if (chatId === null) return { ok: false, reason: 'no_conversation' };
  // Main builds the conversation from the stored transcript, as it does to
  // continue a chat on another harness.
  const response = await window.api.chat.generateHandoffSummary({
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId: task.id,
    chatId,
    conversationText: '',
    kind: 'continue-on-other-harness',
  });
  if (response.modelUnavailable !== undefined)
    return { ok: false, reason: 'handoff_model_unavailable' };
  if (response.summary.trim() === '')
    return { ok: false, reason: 'handoff_failed' };
  const text = legacyTaskHandoffPrompt(task.title, response.summary);
  return chatDraftFits(appendDraftText(undefined, text))
    ? { ok: true, text }
    : { ok: false, reason: 'handoff_too_long' };
}

/**
 * Puts the handoff in the Bot's Primary composer as a draft (Rule D). The
 * composer lives in the Bot renderer, so this posts it there, before the Bot
 * opens: a mounted composer merges it into its live value, and otherwise
 * it follows the stored draft as new paragraphs. Nothing is sent. False when
 * storage refused the post: main still holds the handoff in its journal
 * (Rule A), and Try again posts it again.
 */
export function saveLegacyTaskHandoffDraft(
  chatId: string,
  text: string,
): boolean {
  try {
    postChatDraftText(chatId, text);
    return true;
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}
