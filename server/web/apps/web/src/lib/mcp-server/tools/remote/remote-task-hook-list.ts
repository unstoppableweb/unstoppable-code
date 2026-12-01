import type { ConnectedHostRoute } from '../../host-tool';
import {
  hostTaskHookListResultSchema,
  type HostTaskHookListInput,
  type HostTaskHookListResult,
} from '../../host-wire/task-chat';
import { projectRemoteControlAgentHooks } from '../../remotes/reads/hooks';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import { loadConnectedTask } from './connected-loaders';
import { connectedOrganizationError } from './connected-organization';
import { readDirectHost } from './direct-reads';
import { remoteNotFound } from './projection';
import { openDirectSession, remoteAgentReads } from './target';

type HookRead =
  | { ok: true; hooks: HostTaskHookListResult['hooks'] }
  | { ok: false; error: ToolError };

function unavailable(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'unavailable',
      'The hooks could not be loaded. Try again to refresh this task.',
    ),
  };
}

/**
 * One worktree's hooks, read live from `worktree:activity-entities`. The
 * caller authorizes the task first; this read never widens that scope. A
 * failed or malformed read is `unavailable`, never an empty list.
 */
export async function readConnectedTaskHooks(
  remote: ResolvedRemote,
  identity: { localWorkspaceId: string; localTaskId: string },
): Promise<HookRead> {
  const read = await readDirectHost(
    () => openDirectSession(remote),
    (session) =>
      session.host.listActivityEntities({
        projectId: identity.localWorkspaceId,
        worktreeId: identity.localTaskId,
      }),
  );
  if (!read.ok) {
    return read.error.code === 'unavailable' ? unavailable() : read;
  }
  const descriptors = projectRemoteControlAgentHooks(
    {
      scope: 'hooks',
      entities: [...read.value],
      generatedAt: new Date().toISOString(),
    },
    {
      sessionId: remote.sessionId,
      localWorkspaceId: identity.localWorkspaceId,
      localWorktreeId: identity.localTaskId,
    },
  );
  const parsed = hostTaskHookListResultSchema.safeParse({
    host: remote.hostCode,
    hooks: descriptors.map((hook) => ({
      hookKey: hook.hookKey,
      name: hook.name,
      trigger: hook.triggerName,
      paused: hook.paused ?? false,
      ...(hook.runDisabledReason === undefined
        ? {}
        : { runDisabledReason: hook.runDisabledReason }),
    })),
  });
  return parsed.success
    ? { ok: true, hooks: parsed.data.hooks }
    : unavailable();
}

export const connectedTaskHookListRoute: ConnectedHostRoute<
  HostTaskHookListInput,
  HostTaskHookListResult
> = {
  connected: async (input, context, remote) => {
    const organizationError = connectedOrganizationError(input);
    if (organizationError !== null) {
      return { ok: false, error: organizationError };
    }
    try {
      const loaded = await loadConnectedTask(
        context,
        remote,
        remoteAgentReads(remote),
        input.taskId,
        false,
      );
      if (!loaded.ok) return loaded;
      if (loaded.value.task.taskId !== input.taskId) return remoteNotFound();
      // A no-repository task has no worktree, so it has no hooks to read.
      const read =
        loaded.value.identity.kind === 'work_entry'
          ? { ok: true as const, hooks: [] }
          : await readConnectedTaskHooks(remote, loaded.value.identity);
      if (!read.ok) return read;
      return {
        ok: true,
        output: { host: input.host, hooks: read.hooks },
        text: 'Loaded task hooks.',
      };
    } catch {
      return unavailable();
    }
  },
};
