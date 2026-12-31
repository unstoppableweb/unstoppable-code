import { topicFileKeyIdentity } from './topic-identity';

export const CHAT_HISTORY_PROFILE_FILE_KEY = 'topics/chat-history-profile.md';

export function isChatHistoryProfileTopic(filename: string): boolean {
  return topicFileKeyIdentity(filename) === CHAT_HISTORY_PROFILE_FILE_KEY;
}

const PROFILE_REFERENCE = new RegExp(
  `(?<![A-Za-z0-9._-])${CHAT_HISTORY_PROFILE_FILE_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9._-])`,
  'i',
);

export function upsertChatHistoryProfileIndexLine(
  memoryMd: string,
  line: string,
): string {
  const kept: string[] = [];
  let afterRemoval = false;
  for (const current of memoryMd.replace(/\r\n?/g, '\n').split('\n')) {
    if (PROFILE_REFERENCE.test(current)) {
      afterRemoval = true;
      continue;
    }
    const blank = current.trim() === '';
    if (afterRemoval && blank && kept[kept.length - 1]?.trim() === '') {
      continue;
    }
    afterRemoval = false;
    kept.push(current);
  }
  const firstContent = kept.findIndex((current) => current.trim() !== '');
  const headingEnd =
    firstContent >= 0 && /^#\s/.test(kept[firstContent] ?? '')
      ? firstContent + 1
      : 0;
  const head = kept.slice(0, headingEnd);
  const rest = kept.slice(headingEnd);
  while (rest.length > 0 && rest[0]?.trim() === '') rest.shift();
  while (rest.length > 0 && rest[rest.length - 1]?.trim() === '') rest.pop();
  const lines = [
    ...head,
    ...(head.length > 0 ? [''] : []),
    line,
    ...(rest.length > 0 ? ['', ...rest] : []),
  ];
  return `${lines.join('\n')}\n`;
}

export function findChatHistoryProfileIndexLine(
  memoryMd: string,
): string | undefined {
  return memoryMd
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .find((line) => PROFILE_REFERENCE.test(line));
}

export function removeChatHistoryProfileIndexLines(
  memoryMd: string,
): string | null {
  const kept = memoryMd
    .split('\n')
    .filter((current) => !PROFILE_REFERENCE.test(current))
    .join('\n');
  return kept.trim() === '' ? null : kept;
}

export function replaceChatHistoryProfileIndexLine(
  memoryMd: string,
  line: string,
): string {
  const lines = memoryMd.split('\n');
  const lineEnd = (current: string): string =>
    current.endsWith('\r') ? '\r' : '';
  const existing = lines.findIndex((current) =>
    PROFILE_REFERENCE.test(current),
  );
  if (existing >= 0) {
    return lines
      .flatMap((current, index) => {
        if (index === existing) return [`${line}${lineEnd(current)}`];
        return index > existing && PROFILE_REFERENCE.test(current)
          ? []
          : [current];
      })
      .join('\n');
  }
  const eol = memoryMd.includes('\r\n') ? '\r' : '';
  const firstContent = lines.findIndex((current) => current.trim() !== '');
  if (firstContent >= 0 && /^#\s/.test(lines[firstContent] ?? '')) {
    lines.splice(firstContent + 1, 0, eol, `${line}${eol}`);
    return lines.join('\n');
  }
  return memoryMd === ''
    ? `${line}\n`
    : [`${line}${eol}`, eol, ...lines].join('\n');
}

export function keepChatHistoryProfile(
  previousMemoryMd: string,
  output: {
    memoryMd: string;
    topicFiles?: Array<{ filename: string; content: string }>;
  },
): {
  memoryMd: string;
  topicFiles?: Array<{ filename: string; content: string }>;
} {
  const topicFiles = output.topicFiles?.filter(
    (topic) => !isChatHistoryProfileTopic(topic.filename),
  );
  const profileLine = findChatHistoryProfileIndexLine(previousMemoryMd);
  return {
    memoryMd: profileLine
      ? upsertChatHistoryProfileIndexLine(output.memoryMd, profileLine)
      : output.memoryMd,
    ...(topicFiles ? { topicFiles } : {}),
  };
}
