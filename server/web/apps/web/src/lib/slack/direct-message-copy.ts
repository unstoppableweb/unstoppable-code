import 'server-only';
import { SLACK_NO_REPLY_MARKER } from '@canopy/protocol/remote-control/channels';
import { SLACK_AGENT_SESSION_TITLE_MAX } from './web-api';

export const SLACK_DIRECT_MESSAGE_NOTE =
  '[Slack direct message: they wrote to you in a direct message, not in a channel thread, so ignore any guidance that says they mentioned you in a thread, that teammates can read your reply, or that your reply already mentions them. Only they and you are in this conversation, but Slack stores it. Still never post secrets, or file contents they did not ask for, and never carry what they say here into a channel thread. The earlier messages in this thread are usually already in this tab; use slack_thread.read only to read a file they attached, which a [Slack attachment: …] note tells you about. Always answer, and never reply with ' +
  SLACK_NO_REPLY_MARKER +
  '.]';

export function slackDirectMessageText(text: string): string {
  return `${SLACK_DIRECT_MESSAGE_NOTE}\n\n${text}`;
}

const SESSION_TITLE_MAX = Math.min(200, SLACK_AGENT_SESSION_TITLE_MAX);

function plainSlackText(text: string): string {
  return text.replace(/<([^<>]*)>/g, (_match, inner: string) => {
    const bar = inner.indexOf('|');
    const label = bar === -1 ? '' : inner.slice(bar + 1);
    const target = bar === -1 ? inner : inner.slice(0, bar);
    if (label !== '') {
      if (target.startsWith('#')) return `#${label}`;
      if (target.startsWith('@')) return `@${label}`;
      return label;
    }
    if (target.startsWith('!')) {
      const word = target.slice(1).split('^')[0] ?? '';
      return word === '' ? '' : `@${word}`;
    }
    if (target.startsWith('@') || target.startsWith('#')) return '';
    return target;
  });
}

export function slackSessionTitle(prepared: string): string | null {
  const title = plainSlackText(prepared)
    // eslint-disable-next-line no-control-regex -- removing control characters is the point.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (title === '') return null;
  const cut = Array.from(title).slice(0, SESSION_TITLE_MAX).join('').trim();
  return cut === '' ? null : cut;
}
