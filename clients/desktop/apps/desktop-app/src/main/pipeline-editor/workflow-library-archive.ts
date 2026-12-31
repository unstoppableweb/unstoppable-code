import { randomUUID } from 'node:crypto';
import type { WorkflowArchiveRoute } from '../canopy-runtime/daemon-chat-scope-workflow-archive-route';
import type { WorkflowAttachmentStore } from './workflow-attachments';
import type { WorkflowChatRegistry } from './workflow-chat-registry';

export interface WorkflowLibraryArchiveDeps {
  readonly route: WorkflowArchiveRoute;
  readonly registry: Pick<
    WorkflowChatRegistry,
    'getWorkflowChatScope' | 'resolveOrCreateLegacyWorkflowArchiveScope'
  >;
  readonly attachments: Pick<WorkflowAttachmentStore, 'copyToScope'>;
  readonly isSourceUnavailable: (error: unknown) => error is Error;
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
  if (applied.outcome === 'planned')
    throw new Error('The workflow Library archive was not written.');
  if (unavailable) throw unavailable;
}
