/**
 * The New Bot setup's two calls to main around a typed job (CAN-10625):
 * describing it as a template would, and handing the first job to the new
 * Bot's Primary chat.
 */
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  BOT_JOB_SUGGESTION_JOB_MAX,
  parseBotJobSuggestion,
  type BotJobSuggestion,
} from '@canopy/protocol/bots/job-suggestion';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/**
 * The typed job described by main's helper model, checked again with the
 * template schema (R2). `null` on any failure, timeout, refusal or invalid
 * reply: the setup then uses the plain summary (R6). Never throws.
 */
export async function suggestDesktopBotJob(
  requestId: string,
  job: string,
): Promise<BotJobSuggestion | null> {
  const bots = window.api?.bots;
  const text = job.trim().slice(0, BOT_JOB_SUGGESTION_JOB_MAX);
  if (bots === undefined || text === '') return null;
  try {
    const reply = await bots.suggestJob({ requestId, job: text });
    return reply.ok ? parseBotJobSuggestion(reply.suggestion) : null;
  } catch (error: unknown) {
    reportClientAppError(error);
    return null;
  }
}

/** The Bot's Primary chat tab, as the scope's tabs file lists it. */
async function readPrimaryTab(
  botId: BotId,
  primaryChatId: string,
): Promise<PersistedChatTab | undefined> {
  const tabs = await window.api.chat.loadTabs({
    projectId: projectIdForBotId(botId),
    worktreeId: BOT_PRIMARY_SCOPE_ID,
  });
  return tabs.tabs.find((tab) => tab.id === primaryChatId);
}

/** How many of the person's messages the Primary chat holds now. */
export async function readPrimaryUserMessageCount(
  botId: BotId,
  primaryChatId: string,
): Promise<number | null> {
  try {
    const tab = await readPrimaryTab(botId, primaryChatId);
    if (tab === undefined) return 0;
    return (
      tab.transcript?.userMessageCount ??
      tab.messages.filter((message) => message.role === 'user').length
    );
  } catch (error: unknown) {
    reportClientAppError(error);
    return null;
  }
}

/**
 * R9: whether the Primary chat shows a person's message from this send: its
 * loaded messages hold the id, its transcript's newest row is that id, or it
 * holds more of the person's messages than before the send. The tabs file
 * may list the tab without bodies, so the id alone can't decide. A failed
 * read is "not yet".
 */
export async function readFirstJobLanded(
  botId: BotId,
  primaryChatId: string,
  messageId: string,
  userMessagesBefore: number | null,
): Promise<boolean> {
  try {
    const tab = await readPrimaryTab(botId, primaryChatId);
    if (tab === undefined) return false;
    if (tab.messages.some((message) => message.id === messageId)) return true;
    if (tab.transcript?.lastMessageId === messageId) return true;
    const count =
      tab.transcript?.userMessageCount ??
      tab.messages.filter((message) => message.role === 'user').length;
    return userMessagesBefore !== null && count > userMessagesBefore;
  } catch (error: unknown) {
    reportClientAppError(error);
    return false;
  }
}
