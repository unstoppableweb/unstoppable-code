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

/** The chat store calls `worktree.create_from_link` opens its chat with. */
export interface LinkWorktreeChatPorts {
  /** A split-locked worktree refuses a first message. */
  lockError: (scope: ChatScope) => AppAdvisorActionError | undefined;
  /** Moves the person's view to the worktree. */
  select: (scope: ChatScope) => void;
  /** Loads the worktree's chats without selecting it; false when it failed. */
  load: (scope: ChatScope) => Promise<boolean>;
  /** Creates a chat tab in the worktree and returns its id. */
  createTab: (scope: ChatScope) => string | undefined;
  /** Sends the first message; rejects when it was not delivered. */
  send: (
    scope: ChatScope & { chatId: string },
    message: string,
  ) => Promise<void>;
  /**
   * CAN-10290 S2b: waits for main's commit of a new chat. The revision it
   * committed at; false when it was not committed; undefined when this
   * window commits it only with its first message.
   */
  committed: (
    scope: ChatScope & { chatId: string },
  ) => Promise<number | false | undefined>;
}

/**
 * Opens the chat of a worktree `worktree.create_from_link` just created and
 * sends its first message (CAN-9551). An agent's request loads the chat in
 * the background, so the person's view never moves. Every answer carries the
 * worktree receipt, so a caller can open the chat after a failure without
 * creating a second worktree. Admission (not cancelled, same invocation
 * scope) is checked here, before the first write and again after the load,
 * the only await before the tab is created and the message sent.
 */
export async function openLinkWorktreeChat(
  input: {
    scope: ChatScope;
    initialMessage?: string;
    /** A request the window made itself; an agent's stays in the background. */
    foreground: boolean;
    /** False once the request was cancelled or its invocation scope changed. */
    stillAdmitted: () => boolean;
    /**
     * CAN-10290 S2b: the Bot's task waits for a slot, so main holds the
     * first message: the answer carries it as `heldPrompt` instead of a send.
     */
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
    // The new tab needs its loaded scope for its canonical creation, which
    // selecting the worktree would otherwise have started.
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
    // A request cancelled meanwhile holds nothing: no prompt starts.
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
      return fail({
        code: 'execution_failed',
        message:
          'Created the worktree, but couldn’t deliver the prompt. Open its chat to retry.',
        retryable: false,
      });
    }
  }
  return { ok: true, result: { ...receipt, chatId } };
}
