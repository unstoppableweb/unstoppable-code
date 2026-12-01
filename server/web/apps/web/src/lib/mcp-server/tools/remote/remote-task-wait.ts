import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskWaitInput,
  HostTaskWaitResult,
} from '../../host-wire/task-chat';
import { connectedOrganizationError } from './connected-organization';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { loadConnectedTask, remoteNotFound } from './projection';
import { subscribeDirectTaskChanges } from './direct-task-wait';
import { remoteAgentReads } from './target';
import {
  taskActivityFingerprint,
  taskActivityIsIdle,
  taskAgentIsIdle,
  waitForConnectedSnapshot,
  type ConnectedWaitRuntime,
} from './read-support';

export async function runConnectedTaskWait(
  input: HostTaskWaitInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  runtime?: ConnectedWaitRuntime,
): Promise<ToolServiceOutcome<HostTaskWaitResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const service = remoteAgentReads(remote);
    const waited = await waitForConnectedSnapshot({
      timeoutSeconds: input.timeoutSeconds,
      until: input.until,
      read: (deadline) =>
        loadConnectedTask(
          context,
          remote,
          service,
          input.taskId,
          false,
          deadline,
        ),
      changed: (before, after) =>
        taskActivityFingerprint(before.task, before.chats) !==
        taskActivityFingerprint(after.task, after.chats),
      idle: (value, until) =>
        until === 'agent_idle'
          ? taskAgentIsIdle(value.task)
          : taskActivityIsIdle(value.task),
      deadlineMessage: 'Task status could not be loaded before the deadline.',
      ...(runtime === undefined ? {} : { runtime }),
      // The session's stale signal marks every chat's turn start and end.
      subscribe: () => subscribeDirectTaskChanges(remote, []),
    });
    if (!waited.ok) return waited;
    if (waited.value.task.taskId !== input.taskId) return remoteNotFound();
    return {
      ok: true,
      output: {
        host: input.host,
        task: { ...waited.value.task, host: input.host },
        changed: waited.changed,
        timedOut: waited.timedOut,
      },
      text: waited.timedOut
        ? 'Waited for the task until the deadline.'
        : 'Loaded the latest task state.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Task status could not be loaded.'),
    };
  }
}

export const connectedTaskWaitRoute: ConnectedHostRoute<
  HostTaskWaitInput,
  HostTaskWaitResult
> = {
  connected: (input, context, remote) =>
    runConnectedTaskWait(input, context, remote),
};
