import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError, type ToolError } from '../../tool-errors';
import { connectedOrganizationError } from './connected-organization';
import { loadConnectedTask, resolveConnectedTaskIdentity } from './projection';
import {
  resolveRemoteReadTarget,
  type RemoteReadTarget,
  remoteAgentReads,
} from './target';

type Failure = { ok: false; error: ToolError };

/** Authorize exactly one project-wide or task-local content scope. */
export async function resolveConnectedContentTarget(
  context: ServerAuthorizedToolContext,
  input: {
    projectId?: string;
    taskId?: string;
    organizationId?: string;
    noCache?: boolean;
  },
  remote: ResolvedRemote,
  repositoryOnly = false,
): Promise<{ ok: true; target: RemoteReadTarget } | Failure> {
  const organization = connectedOrganizationError(input);
  if (organization !== null) return { ok: false, error: organization };
  if ((input.projectId === undefined) === (input.taskId === undefined)) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Choose exactly one projectId or taskId.',
      ),
    };
  }
  if (input.taskId !== undefined) {
    if (repositoryOnly) {
      const identity = await resolveConnectedTaskIdentity(
        context,
        remote,
        input.taskId,
      );
      if (identity?.kind === 'work_entry') {
        // Authorize the negative answer without issuing an impossible host read.
        const authorized = await loadConnectedTask(
          context,
          remote,
          remoteAgentReads(remote),
          input.taskId,
          false,
        );
        if (!authorized.ok) return authorized;
        return {
          ok: false,
          error: toolError('invalid_argument', 'This task has no repository.'),
        };
      }
    }
    const loaded = await loadConnectedTask(
      context,
      remote,
      remoteAgentReads(remote),
      input.taskId,
      input.noCache === true,
    );
    if (!loaded.ok) return loaded;
    if (repositoryOnly && loaded.value.local.kind !== 'worktree') {
      return {
        ok: false,
        error: toolError('invalid_argument', 'This task has no repository.'),
      };
    }
    return {
      ok: true,
      target: {
        remote,
        projectId: loaded.value.task.projectId,
        organizationId: loaded.value.task.organizationId,
        localWorkspaceId: loaded.value.local.localWorkspaceId,
        worktreeId: input.taskId,
        localWorktreeId: loaded.value.local.localTaskId,
        taskKind: loaded.value.local.kind,
      },
    };
  }
  if (input.projectId === undefined) {
    return {
      ok: false,
      error: toolError('invalid_argument', 'A projectId is required.'),
    };
  }
  const resolved = await resolveRemoteReadTarget(
    context,
    { projectId: input.projectId },
    remote,
  );
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    target: {
      ...resolved.target,
      ...(resolved.target.projectKind === 'no_repository'
        ? { taskKind: 'work_entry' }
        : {}),
    },
  };
}
