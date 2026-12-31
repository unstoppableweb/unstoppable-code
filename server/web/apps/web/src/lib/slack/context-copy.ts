import 'server-only';

export const SLACK_THREAD_REPLY_NOTE =
  '[Slack thread reply: they mentioned you in a reply inside an existing thread. This tab holds only their messages to you and your replies, not the rest of the thread or its screenshots and files, and people often point at those without naming them. Unless their message is complete on its own, or this tab already holds what they refer to, read the thread with slack_thread.read before you answer, open any image or file their request could be about with slack_thread.open_file, and never ask what they mean before trying to read it.]';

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
  readonly threadReply: boolean;
  readonly fileCount: number;
}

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
