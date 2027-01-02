import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { WorkflowLibraryArchiveFailure } from '@canopy/desktop-shared/types';
import { isRecord } from '../lib/type-guards';
import type { WorkflowArchiveRoute } from '../canopy-runtime/daemon-chat-scope-workflow-archive-route';
import type { WorkflowAttachmentStore } from './workflow-attachments';
import type { WorkflowChatRegistry } from './workflow-chat-registry';

export class WorkflowLibraryAttachmentsMissingError extends Error {
  override readonly name = 'WorkflowLibraryAttachmentsMissingError';
  declare readonly cause: Error;

  constructor(cause: Error) {
    super(cause.message);
    this.cause = cause;
  }
}

export function workflowLibraryArchiveFailure(
  error: unknown,
): WorkflowLibraryArchiveFailure {
  if (error instanceof WorkflowLibraryAttachmentsMissingError)
    return 'attachments_missing';
  const details =
    error instanceof CanopyOperationError ? error.payload.details : undefined;
  switch (isRecord(details) ? details.archivedChats : undefined) {
    case 'none':
      return 'none_archived';
    case 'some':
      return 'some_archived';
    default:
      return 'unfinished';
  }
}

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
  if (unavailable)
    throw new WorkflowLibraryAttachmentsMissingError(unavailable);
}
