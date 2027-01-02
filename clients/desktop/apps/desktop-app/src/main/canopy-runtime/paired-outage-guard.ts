import type { CanopyQueryResult } from '@canopy/protocol/canopy-core';
import type { ChatCommand } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';

type Task = CanopyQueryResult<'core.chat.snapshot.get'>;
type StillMeant = (before: Task, now: Task) => boolean;

export const PAIRED_OUTAGE_REASON =
  'The host computer was reconnecting, and these chats may have changed meanwhile. Nothing was changed. Check them, then try again.';

const OPEN_MS = 20;
const SHORT_WAIT_MS = 500;
const READ_BUDGET_MS = 2_000;

const unreadArchives = (task: Task): Set<string> =>
  new Set(
    task.archives
      .filter(({ unread }) => unread)
      .map(({ chatId, archivedAt }) => JSON.stringify([chatId, archivedAt])),
  );

const nothingNewlyUnread =
  (chatId?: string): StillMeant =>
  (before, now) => {
    const known = unreadArchives(before);
    return [
      ...unreadArchives(
        chatId === undefined
          ? now
          : {
              ...now,
              archives: now.archives.filter((entry) => entry.chatId === chatId),
            },
      ),
    ].every((entry) => known.has(entry));
  };

const chatNotNewlyUnread =
  (chatId: string): StillMeant =>
  (before, now) => {
    const shown = (task: Task): string | undefined => {
      const tab = task.tabs.items.find((item) => item.chatId === chatId);
      return tab?.unread === true
        ? JSON.stringify([tab.transcriptRevision, tab.saved?.markerRevision])
        : undefined;
    };
    const unread = shown(now);
    return unread === undefined || unread === shown(before);
  };

const noNewerAttention =
  (chatId: string): StillMeant =>
  (before, now) => {
    const marker = (task: Task): number | undefined =>
      task.tabs.items.find((item) => item.chatId === chatId)?.saved
        ?.markerRevision;
    return (
      !now.tabs.items.some((item) => item.chatId === chatId) ||
      (marker(now) === marker(before) &&
        chatNotNewlyUnread(chatId)(before, now))
    );
  };

function stillMeantBy(command: ChatCommand): StillMeant | undefined {
  switch (command.type) {
    case 'chat.mark_all_archives_read':
      return nothingNewlyUnread();
    case 'chat.mark_archive_read':
      return command.unread
        ? undefined
        : nothingNewlyUnread(command.archiveEntryId);
    case 'chat.mark_read':
      return command.attentionVersion === undefined
        ? chatNotNewlyUnread(command.chatId)
        : undefined;
    case 'chat.dismiss_attention':
      return command.attentionVersion === undefined
        ? noNewerAttention(command.chatId)
        : undefined;
    default:
      return undefined;
  }
}

async function readTask(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<Task | undefined> {
  try {
    const [{ getActiveDesktopRuntimeIfAccepting }, { desktopChatReader }] =
      await Promise.all([
        import('./desktop-runtime'),
        import('./desktop-runtime-identity'),
      ]);
    return await getActiveDesktopRuntimeIfAccepting()?.query(
      'core.chat.snapshot.get',
      {
        scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      },
      {
        caller: desktopChatReader('chat-state-port'),
        signal: AbortSignal.timeout(READ_BUDGET_MS),
      },
    );
  } catch (error) {
    logMainProcessWarn(
      "[paired-outage] Couldn't read a task while its connection was down",
      error,
    );
    return undefined;
  }
}

function endsWithin(wait: Promise<void>, limitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), limitMs);
    const ended = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    void wait.then(ended, ended);
  });
}

export async function throughPairedOutage(
  request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly command: ChatCommand;
  },
  wait: () => Promise<void>,
): Promise<() => Promise<boolean>> {
  const waiting = wait();
  const mayBeSent = (): Promise<boolean> => Promise.resolve(true);
  const stillMeant = stillMeantBy(request.command);
  if (!stillMeant || (await endsWithin(waiting, OPEN_MS))) {
    await waiting;
    return mayBeSent;
  }
  const noted: { task?: Task } = {};
  void readTask(request).then((task) => {
    if (task) noted.task = task;
  });
  if (await endsWithin(waiting, SHORT_WAIT_MS)) {
    await waiting;
    return mayBeSent;
  }
  const before = noted.task;
  await waiting;
  return async () => {
    const now = before && (await readTask(request));
    return before !== undefined && now !== undefined && stillMeant(before, now);
  };
}
