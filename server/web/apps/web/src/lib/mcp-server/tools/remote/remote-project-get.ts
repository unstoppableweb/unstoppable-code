import { z } from 'zod';
import {
  projectGetResultSchema,
  type ProjectSummary,
} from '@canopy/protocol/portable-tasks';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { remoteAgentReads } from './target';
import {
  projectRemoteProjects,
  remoteNotFound,
  remoteReadMetadata,
  refreshRemote,
  resolveProjectIdentity,
  selectedRemoteProjectIds,
  snapshotProjects,
  type RemoteReadMetadata,
} from './projection';

const inputSchema = z.strictObject({
  remoteId: z.uuid(),
  projectId: z.uuid(),
  noCache: z.boolean().default(false),
});

export async function runConnectedProjectGet(
  input: Omit<z.infer<typeof inputSchema>, 'remoteId'>,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<z.infer<typeof projectGetResultSchema>>> {
  try {
    const localWorkspaceId = await resolveProjectIdentity(
      context,
      remote,
      input.projectId,
    );
    if (localWorkspaceId === null) return remoteNotFound();
    const selected = selectedRemoteProjectIds(context, remote);
    if (selected !== null && !selected.has(input.projectId)) {
      return remoteNotFound();
    }

    const service = remoteAgentReads(remote, {
      chargeRefreshes: input.noCache,
    });
    let project: ProjectSummary | undefined;
    // A direct remote has no server-held copy: every read is live.
    const refreshed = await refreshRemote(service, context, remote, {
      scope: 'workspace',
      localWorkspaceId,
    });
    if (!refreshed.ok) return refreshed;
    const metadata: RemoteReadMetadata = remoteReadMetadata(refreshed.value);
    const localProject = snapshotProjects(refreshed.value).find(
      (item) => item.localWorkspaceId === localWorkspaceId,
    );
    if (localProject !== undefined) {
      project = (
        await projectRemoteProjects(context, remote, [localProject], metadata)
      ).find((item) => item.projectId === input.projectId);
    }

    if (project === undefined) return remoteNotFound();
    return {
      ok: true,
      output: { project, ...metadata },
      text: 'Loaded project details.',
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Project details could not be loaded.'),
    };
  }
}
