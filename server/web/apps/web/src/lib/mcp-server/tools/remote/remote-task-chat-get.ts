import { type ChatSummary } from '@canopy/protocol/portable-tasks';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatGetInput,
  HostTaskChatGetResult,
} from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import { fitPreviewQueue } from '../hosts/read-result-budget';
import type { ServerAuthorizedToolContext } from '../../types';
import { loadConnectedChat, remoteNotFound } from './projection';
import { remoteAgentReads } from './target';

async function runChatGet(
  input: HostTaskChatGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatGetResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const loaded = await loadConnectedChat(
      context,
      remote,
      remoteAgentReads(remote),
      input.taskId,
      input.chatId,
      input.noCache ?? false,
    );
    if (!loaded.ok) return loaded;
    if (
      loaded.value.task.taskId !== input.taskId ||
      loaded.value.chat.chatId !== input.chatId
    ) {
      return remoteNotFound();
    }
    const chat: ChatSummary = loaded.value.chat;
    const queue = fitPreviewQueue(
      { host: input.host, chat: { ...chat, host: input.host } },
      loaded.value.queue,
      'Loaded chat details.',
    );
    if (queue === null) {
      return {
        ok: false,
        error: toolError(
          'resource_exhausted',
          'The result is larger than this server returns in one call.',
        ),
      };
    }
    return {
      ok: true,
      output: {
        host: input.host,
        chat: { ...chat, host: input.host },
        queue,
      },
      text: 'Loaded chat details.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Chat details could not be loaded.'),
    };
  }
}

export const connectedTaskChatGetRoute: ConnectedHostRoute<
  HostTaskChatGetInput,
  HostTaskChatGetResult
> = {
  connected: runChatGet,
};
