import { randomUUID } from 'node:crypto';
import type { WorkflowArchiveRoute } from '../canopy-runtime/daemon-chat-scope-workflow-archive-route';
import type { WorkflowAttachmentStore } from './workflow-attachments';
import type { WorkflowChatRegistry } from './workflow-chat-registry';

/*
 * CAN-6995 (boss ruling, push 12): a workflow assistant Library archived by
 * core-daemon (core.chat.scope.workflowArchive), the daemon route's
 * ChatStateService.copyWorkflowLibraryArchive. Electron main keeps what it
 * owns: its sealed workflow chat registry checks the Library binding and
 * resolves (or creates) the owner's archive scope, and it copies the
 * workflow attachment blobs between the two scopes. The daemon reads and
 * writes the chats. An empty Library writes nothing and creates no archive
 * scope. An attachment whose source blob is unavailable is still named, and
 * its failure is thrown after the archive is written, so the caller keeps the
 * Library registered and a retry can fill the blob in.
 *
 * The caller (ipc/pipeline-editor.ts) hands in the registry, the attachment
 * store and their typed errors, so this module imports only their types.
 */
export interface WorkflowLibraryArchiveDeps {
  readonly route: WorkflowArchiveRoute;
  readonly registry: Pick<
    WorkflowChatRegistry,
    'getWorkflowChatScope' | 'resolveOrCreateLegacyWorkflowArchiveScope'
  >;
  readonly attachments: Pick<WorkflowAttachmentStore, 'copyToScope'>;
  /** WorkflowSourceAttachmentUnavailableError: a retryable source blob. */
  readonly isSourceUnavailable: (error: unknown) => error is Error;
  /** WorkflowChatScopeAccessError: the scope is no Library. */
  readonly accessError: () => Error;
}

export async function archiveWorkflowLibraryInDaemon(
  sourceScopeId: string,
  deps: WorkflowLibraryArchiveDeps,
): Promise<void> {
  const { route, registry, attachments } = deps;
  const binding = await registry.getWorkflowChatScope(sourceScopeId);
  if (binding?.locator?.kind !== 'library') throw deps.accessError();
  const plan = await route.send({
    sourceScopeId,
    _meta: { idempotencyKey: randomUUID() },
  });
  if (plan.outcome === 'empty') return;
  if (plan.outcome !== 'planned')
    throw new Error('The workflow Library archive plan was not answered.');
  const { scopeId: archiveScopeId } =
    await registry.resolveOrCreateLegacyWorkflowArchiveScope(binding.owner);
  let unavailable: Error | undefined;
  for (const name of plan.attachmentNames) {
    try {
      await attachments.copyToScope(sourceScopeId, archiveScopeId, name);
    } catch (error) {
      if (!deps.isSourceUnavailable(error)) throw error;
      unavailable = error;
    }
  }
  const applied = await route.send({
    sourceScopeId,
    archiveScopeId,
    attachmentNames: plan.attachmentNames,
    _meta: { idempotencyKey: randomUUID() },
  });
  // `empty`: the Library emptied since the plan, so nothing is left to keep.
  if (applied.outcome === 'planned')
    throw new Error('The workflow Library archive was not written.');
  if (unavailable) throw unavailable;
}
