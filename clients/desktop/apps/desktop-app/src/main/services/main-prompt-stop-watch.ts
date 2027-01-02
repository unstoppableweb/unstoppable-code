export interface MainPromptStart {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
}

export interface MainPromptStopWatch {
  readonly stopped: boolean;
  readonly pressed: boolean;
}

interface Watch {
  readonly start: MainPromptStart;
  stopped: boolean;
  pressed: boolean;
}

const watches = new Set<Watch>();

function watchesOf(
  chat: Omit<MainPromptStart, 'userMessageId'>,
  userMessageId: string | undefined,
): Watch[] {
  return [...watches].filter(
    ({ start }) =>
      start.projectId === chat.projectId &&
      start.worktreeId === chat.worktreeId &&
      start.chatId === chat.chatId &&
      (userMessageId === undefined || start.userMessageId === userMessageId),
  );
}

export async function withMainPromptStopWatch<T>(
  start: MainPromptStart,
  run: (watch: MainPromptStopWatch) => Promise<T>,
): Promise<T> {
  const watch: Watch = {
    start,
    stopped: false,
    pressed: false,
  };
  watches.add(watch);
  try {
    return await run(watch);
  } finally {
    watches.delete(watch);
  }
}

export function isMainPromptStarting(
  chat: Omit<MainPromptStart, 'userMessageId'>,
  userMessageId?: string,
): boolean {
  return watchesOf(chat, userMessageId).length > 0;
}

export function noteMainPromptStop(
  chat: Omit<MainPromptStart, 'userMessageId'>,
  userMessageId: string | undefined,
  pressed: boolean,
): boolean {
  const found = watchesOf(chat, userMessageId);
  for (const watch of found) {
    watch.stopped = true;
    watch.pressed ||= pressed;
  }
  return found.length > 0;
}

export function isMainPromptStopped(prompt: MainPromptStart): boolean {
  return watchesOf(prompt, prompt.userMessageId).some(({ stopped }) => stopped);
}
