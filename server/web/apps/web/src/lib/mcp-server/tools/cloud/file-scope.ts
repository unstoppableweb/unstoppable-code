import { type OwnedWorkspace } from '@/lib/cloud/cloud-service';
import {
  currentSessionChat,
  ownedFileSession,
} from '@/lib/cloud/cloud-session-sandbox-access';
import type { ServerAuthorizedToolContext } from '../../types';
import { toolError, type ToolError } from '../../tool-errors';
import {
  derivedCloudProjectOrganizationId,
  resolveCloudProject,
} from './common';
import { resolveCloudTask } from './task-identities';

type FileSource =
  | { kind: 'workspace' }
  | { kind: 'session'; accountId: string; sessionId: string; key: string };

type FileScopeResolution =
  | {
      ok: true;
      scopeId: string;
      organizationId: string | null;
      workspace: OwnedWorkspace;
      source: FileSource;
    }
  | { ok: false; error: ToolError };

/** Resolve an explicit scope without substituting another task's files. */
export async function resolveCloudFileScope(
  context: ServerAuthorizedToolContext,
  input: { projectId?: string; taskId?: string; organizationId?: string },
): Promise<FileScopeResolution> {
  if ((input.projectId === undefined) === (input.taskId === undefined)) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Provide exactly one of projectId or taskId.',
      ),
    };
  }
  if (input.projectId !== undefined) {
    const organizationId =
      input.organizationId ??
      (await derivedCloudProjectOrganizationId(context, input.projectId));
    if (organizationId === null)
      return {
        ok: false,
        error: toolError('not_found', 'This project was not found.'),
      };
    const project = await resolveCloudProject(context, {
      projectId: input.projectId,
      organizationId,
    });
    if (!project.ok) return project;
    return {
      ok: true,
      scopeId: input.projectId,
      workspace: project.workspace,
      organizationId: project.organization.externalId,
      source: { kind: 'workspace' },
    };
  }
  if (input.taskId === undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Provide exactly one of projectId or taskId.',
      ),
    };
  }
  const resolved = await resolveCloudTask(context, {
    taskId: input.taskId,
    organizationId: input.organizationId,
  });
  if (!resolved.ok) return resolved;
  let source: FileSource;
  if (resolved.task.kind === 'worktree') {
    const sessionId = resolved.task.row.gitCoreSessionId;
    if (sessionId === null || resolved.task.row.coreSandboxId === null) {
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          "This task's files aren't available yet.",
        ),
      };
    }
    source = {
      kind: 'session',
      accountId: resolved.workspace.coreContextAccountId,
      sessionId,
      key: 'cloud',
    };
  } else {
    // Resolve only the task owner's current binding; a non-waking read cannot
    // provision a runtime or address a retired worktree binding.
    const current = await currentSessionChat(
      context.user.id,
      resolved.task.row.ownerChat.externalId,
      'read',
    );
    if (!current.ok)
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          "This task's files aren't available yet.",
        ),
      };
    const session = ownedFileSession(current.value, 'read');
    source = {
      kind: 'session',
      accountId: session.accountId,
      sessionId: session.coreAgentSessionId,
      key: session.sandboxKey,
    };
  }
  return {
    ok: true,
    scopeId: input.taskId,
    workspace: resolved.workspace,
    organizationId: resolved.organization?.externalId ?? null,
    source,
  };
}
