import type { WorkerScriptContext } from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';

import type { FilesystemScopeCatalog } from '../../filesystem/scope-reader';

export function scriptContextDirectory(
  catalog: Pick<FilesystemScopeCatalog, 'byId'>,
  scope: { readonly workspaceId: string },
  context: WorkerScriptContext,
): string | null {
  const root =
    context.kind === 'project' || context.kind === 'workspace-root'
      ? (catalog.byId.get(scope.workspaceId) ??
        catalog.byId.get(WORKSPACE_ROOT_REPO_ID))
      : context.kind === 'workspace-repo'
        ? catalog.byId.get(context.repoId)
        : undefined;
  if (root === undefined || root.kind === 'attachments') return null;
  return root.absolutePath;
}
