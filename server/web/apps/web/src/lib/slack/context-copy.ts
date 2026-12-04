// ---------------------------------------------------------------------------
// The context notes a Slack message is sent with, after the follow-up or DM
// note: what the Orchestrator can't tell from the text alone. Only the text
// reaches it, so a mention made as a reply inside a thread gets the
// thread-reply note (the rest of the thread isn't in its tab), and a message
// Slack listed files on gets the attachment note. Both point it at the thread
// read. Like the other notes they travel with the text, so a desktop that
// predates the Slack guidance still gets them.
// ---------------------------------------------------------------------------

import 'server-only';

/** The note for a mention that replies inside an existing thread. */
export const SLACK_THREAD_REPLY_NOTE =
  '[Slack thread reply: they mentioned you in a reply inside an existing thread. This tab holds only their messages to you and your replies, not the rest of the thread or its screenshots and files, and people often point at those without naming them. Unless their message is complete on its own, or this tab already holds what they refer to, read the thread with slack_thread.read before you answer, open any image or file their request could be about with slack_thread.open_file, and never ask what they mean before trying to read it.]';

/** The note for a message Slack listed `fileCount` (at least 1) files on. */
export function slackAttachmentNote(
  fileCount: number,
  hasText: boolean,
): string {
  const files = fileCount === 1 ? '1 file' : `${fileCount} files`;
  const them = fileCount === 1 ? 'it' : 'them';
  const noText = hasText
    ? ''
    : " They sent no text, so the file is the request: respond to what it shows, or ask what they'd like done with it.";
  return `[Slack attachment: their message has ${files} attached, such as a screenshot, and only the text reaches you here. Before you answer or ask what they mean, read the thread with slack_thread.read, which includes this message, and open ${them} with slack_thread.open_file.${noText}]`;
}

export interface SlackMessageContext {
  /** A mention made as a reply inside an existing thread. */
  readonly threadReply: boolean;
  /** How many files Slack listed on the message. */
  readonly fileCount: number;
}

/**
 * The prepared text with the context notes ahead of it, each separated by a
 * blank line. Empty text with files is just the notes.
 */
export function withSlackContextNotes(
  prepared: string,
  context: SlackMessageContext,
): string {
  const parts: string[] = [];
  if (context.threadReply) parts.push(SLACK_THREAD_REPLY_NOTE);
  if (context.fileCount > 0) {
    parts.push(slackAttachmentNote(context.fileCount, prepared !== ''));
  }
  if (prepared !== '') parts.push(prepared);
  return parts.join('\n\n');
}
