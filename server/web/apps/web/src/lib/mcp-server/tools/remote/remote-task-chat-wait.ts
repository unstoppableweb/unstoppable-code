import { type ChatSummary } from '@canopy/protocol/portable-tasks';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatWaitInput,
  HostTaskChatWaitResult,
} from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  loadConnectedChat,
  remoteNotFound,
  resolveConnectedChatIdentity,
} from './projection';
import { subscribeDirectTaskChanges } from './direct-task-wait';
import { remoteAgentReads } from './target';
import {
  chatActivityFingerprint,
  chatActivityIsIdle,
  chatAgentIsIdle,
  waitForConnectedSnapshot,
} from './read-support';

async function runChatWait(
  input: HostTaskChatWaitInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatWaitResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const service = remoteAgentReads(remote);
    const identity = await resolveConnectedChatIdentity(
      context,
      remote,
      input.chatId,
    );
    if (identity === null) {
      return remoteNotFound();
    }
    const waited = await waitForConnectedSnapshot({
      timeoutSeconds: input.timeoutSeconds,
      until: input.until,
      read: (deadline) =>
        loadConnectedChat(
          context,
          remote,
          service,
          input.taskId,
          input.chatId,
          false,
          deadline,
        ),
      changed: (before, after) =>
        chatActivityFingerprint(before.chat) !==
        chatActivityFingerprint(after.chat),
      initiallyChanged: (initial) =>
        input.afterTurnId !== undefined &&
        initial.chat.lastTurn?.turnId !== input.afterTurnId,
      idle: (value, until) =>
        until === 'agent_idle'
          ? chatAgentIsIdle(value.chat)
          : chatActivityIsIdle(value.chat.activity),
      deadlineMessage: 'Chat status could not be loaded before the deadline.',
      ...(identity === null
        ? {}
        : {
            subscribe: () =>
              subscribeDirectTaskChanges(remote, [identity.localChatId]),
          }),
    });
    if (!waited.ok) return waited;
    if (
      waited.value.task.taskId !== input.taskId ||
      waited.value.chat.chatId !== input.chatId
    ) {
      return remoteNotFound();
    }
    const chat: ChatSummary = waited.value.chat;
    return {
      ok: true,
      output: {
        host: input.host,
        chat: { ...chat, host: input.host },
        changed: waited.changed,
        timedOut: waited.timedOut,
      },
      text: waited.timedOut
        ? 'Waited for the chat until the deadline.'
        : 'Loaded the latest chat state.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Chat status could not be loaded.'),
    };
  }
}

export const connectedTaskChatWaitRoute: ConnectedHostRoute<
  HostTaskChatWaitInput,
  HostTaskChatWaitResult
> = {
  connected: runChatWait,
};
