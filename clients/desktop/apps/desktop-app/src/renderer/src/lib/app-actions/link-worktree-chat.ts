import type {
  AppAdvisorActionError,
  AppAdvisorJson,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

type ChatScope = { projectId: string; worktreeId: string };

type Answer = {
  ok: boolean;
  result?: AppAdvisorJson;
  error?: AppAdvisorActionError;
};

const PROMPT_WAITING_MESSAGE =
  "The prompt is waiting in the new chat's queue and hasn't started. Don't send it again unless the app restarts first, which empties that queue.";

export interface LinkWorktreeChatPorts {
  lockError: (scope: ChatScope) => AppAdvisorActionError | undefined;
  select: (scope: ChatScope) => void;
  load: (scope: ChatScope) => Promise<boolean>;
  createTab: (scope: ChatScope) => string | undefined;
  send: (
    scope: ChatScope & { chatId: string },
    message: string,
  ) => Promise<void>;
  waiting: (
    scope: ChatScope & { chatId: string },
    message: string,
  ) => Promise<{ reason?: string } | undefined>;
  committed: (
    scope: ChatScope & { chatId: string },
  ) => Promise<number | false | undefined>;
}

export async function openLinkWorktreeChat(
  input: {
    scope: ChatScope;
    initialMessage?: string;
    foreground: boolean;
    stillAdmitted: () => boolean;
    hold?: true;
  },
  ports: LinkWorktreeChatPorts,
): Promise<Answer> {
  const { scope } = input;
  const receipt = {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
  };
  const fail = (error: AppAdvisorActionError): Answer => ({
    ok: false,
    result: receipt,
    error,
  });
  const cancelled = (): Answer | undefined =>
    input.stillAdmitted()
      ? undefined
      : fail({
          code: 'execution_failed',
          message:
            'Creation cancelled after the worktree was registered. The worktree remains available.',
          retryable: false,
        });
  const message = input.initialMessage?.trim() ? input.initialMessage : '';
  const refused = cancelled();
  if (refused) return refused;
  if (message) {
    const lockError = ports.lockError(scope);
    if (lockError) return fail(lockError);
  }
  if (input.foreground) ports.select(scope);
  else {
    const loaded = await ports.load(scope).catch((error: unknown) => {
      reportClientAppError(error);
      return false;
    });
    const refusedAfterLoad = cancelled();
    if (refusedAfterLoad) return refusedAfterLoad;
    if (!loaded)
      return fail({
        code: 'execution_failed',
        message:
          'Created the worktree, but couldn’t load its chats. Open a chat in it with worktree-chat.open_tab instead of creating it again.',
        retryable: false,
      });
  }
  const chatId = ports.createTab(scope);
  if (!chatId)
    return fail({
      code: 'not_found',
      message: `No new chat tab was created for worktree ${scope.projectId}/${scope.worktreeId}.`,
    });
  if (message && input.hold) {
    const revision = await ports
      .committed({ ...scope, chatId })
      .catch((error: unknown) => {
        reportClientAppError(error);
        return false as const;
      });
    const refusedAfterCommit = cancelled();
    if (refusedAfterCommit) return refusedAfterCommit;
    if (revision === false)
      return fail({
        code: 'execution_failed',
        message:
          'Created the worktree, but couldn’t deliver the prompt. Open its chat to retry.',
        retryable: false,
      });
    if (revision !== undefined)
      return {
        ok: true,
        result: { ...receipt, chatId, heldPrompt: { text: message, revision } },
      };
  }
  if (message) {
    try {
      await ports.send({ ...scope, chatId }, message);
    } catch (error) {
      reportClientAppError(error);
      return {
        ...fail({
          code: 'execution_failed',
          message:
            'Created the worktree and its chat, but couldn’t deliver the prompt. Unless it’s already in that chat, send it there again with projects.send_message.',
          retryable: false,
        }),
        result: { ...receipt, chatId },
      };
    }
    const waiting = await ports.waiting({ ...scope, chatId }, message);
    if (waiting)
      return {
        ok: true,
        result: {
          ...receipt,
          chatId,
          waiting: { ...waiting, message: PROMPT_WAITING_MESSAGE },
        },
      };
  }
  return { ok: true, result: { ...receipt, chatId } };
}
