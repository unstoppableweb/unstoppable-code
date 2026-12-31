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

function legacyTaskHandoffPrompt(taskTitle: string, summary: string): string {
  return `${HANDOFF_OPENING}${taskTitle}${HANDOFF_TITLE_END}${summary.trim()}`;
}

export function legacyTaskTitleOf(handoffText: string): string | null {
  if (!handoffText.startsWith(HANDOFF_OPENING)) return null;
  const end = handoffText.indexOf(HANDOFF_TITLE_END, HANDOFF_OPENING.length);
  return end === -1 ? null : handoffText.slice(HANDOFF_OPENING.length, end);
}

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
