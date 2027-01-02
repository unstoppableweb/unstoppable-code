import 'server-only';
import { markdownToMrkdwn } from './reply-format';

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const ESCAPED_PERSON_MENTION = /&lt;@([UW][A-Z0-9]{2,30})&gt;/g;

export function slackAgentPostBody(markdown: string): string {
  return markdownToMrkdwn(markdown)
    .split(CODE)
    .map((run, index) =>
      index % 2 === 1 ? run : run.replace(ESCAPED_PERSON_MENTION, '<@$1>'),
    )
    .join('');
}
