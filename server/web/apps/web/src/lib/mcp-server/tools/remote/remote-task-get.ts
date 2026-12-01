import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskGetInput,
  HostTaskGetResult,
} from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import { remoteAgentReads } from './target';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import type { ResolvedRemote } from '../../remotes/types';
import { loadConnectedTask, remoteNotFound } from './projection';
import { fitReadPage } from '../hosts/read-result-budget';

async function runTaskGet(
  input: HostTaskGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskGetResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const loaded = await loadConnectedTask(
      context,
      remote,
      remoteAgentReads(remote, { chargeRefreshes: input.noCache }),
      input.taskId,
      // A direct remote has no server-held copy: every read is live.
      true,
    );
    if (!loaded.ok) return loaded;
    if (loaded.value.task.taskId !== input.taskId) return remoteNotFound();
    const task = { ...loaded.value.task, host: input.host };
    const chats = loaded.value.chats
      .slice(0, 50)
      .map((chat) => ({ ...chat, host: input.host }));
    const fitted = fitReadPage(chats, (candidate) => ({
      structuredContent: {
        host: input.host,
        task,
        chats: candidate,
        chatsTruncated: loaded.value.chats.length > candidate.length,
      },
      text: 'Loaded task details.',
    }));
    if (fitted === null) {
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
        task,
        chats: fitted.items,
        chatsTruncated: loaded.value.chats.length > fitted.items.length,
      },
      text: 'Loaded task details.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Task details could not be loaded.'),
    };
  }
}

export const connectedTaskGetRoute: ConnectedHostRoute<
  HostTaskGetInput,
  HostTaskGetResult
> = {
  connected: runTaskGet,
};
