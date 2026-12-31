import {
  publishableRevisions,
  type CoreWorkspaceReadProvenance,
} from '@canopy/core-runtime/node/workspace/core-workspace-read-provenance';
import type { WorkspaceReadRevisions } from '@canopy/desktop-shared/workspace-read-revisions';

const WORKSPACE_KEY_PREFIX = 'workspace:';

/**
 * The eligible revisions of a project load's own list read, for the
 * workspaces its reply carries; nothing is read again.
 */
export function projectsLoadRevisions(
  detail:
    | { readonly provenance?: Pick<CoreWorkspaceReadProvenance, 'resources'> }
    | undefined,
  replyWorkspaceIds: Iterable<string>,
): WorkspaceReadRevisions {
  const inReply = new Set(replyWorkspaceIds);
  const revisions = [...publishableRevisions(detail?.provenance)];
  const collection = revisions.find(([key]) => key === 'workspaces')?.[1];
  // Own entries: assigning a `__proto__` id would run the inherited setter.
  const workspaces = Object.fromEntries(
    revisions.flatMap(([key, revision]): [string, number][] => {
      if (!key.startsWith(WORKSPACE_KEY_PREFIX)) return [];
      const workspaceId = key.slice(WORKSPACE_KEY_PREFIX.length);
      return inReply.has(workspaceId) ? [[workspaceId, revision]] : [];
    }),
  );
  return collection === undefined ? { workspaces } : { collection, workspaces };
}
