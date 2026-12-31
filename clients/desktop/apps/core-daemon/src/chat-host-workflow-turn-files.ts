import { join } from 'node:path';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  openWorkflowAttachmentBlob,
  WORKFLOW_ATTACHMENT_EXTENSION,
  WORKFLOW_ATTACHMENT_MAX_BYTES,
  WORKFLOW_ATTACHMENT_NAME,
  WORKFLOW_ATTACHMENTS_ROOT_NAME,
} from '@canopy/core-runtime/node/workflow/attachment-blobs';
import {
  workflowAttachmentNotice,
  type WorkflowAttachmentReadResult,
} from '@canopy/core-runtime/node/workflow/attachment-results';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import {
  checkWorkflowOwner,
  readSealedAttachment,
  type DaemonWorkflowStore,
} from './chat-host-workflow-owner';
import {
  runWorkflowScopeHostWork,
  workflowAttachmentNames,
} from './chat-host-workflow-scopes';

export interface DaemonWorkflowTurnFiles {
  owner(scopeId: string): Promise<string>;
  notice(scopeId: string, names: readonly string[]): Promise<string>;
  read(
    scope: WorkerAgentTurnScope,
    blobId: string,
  ): Promise<WorkflowAttachmentReadResult>;
}

export function createDaemonWorkflowTurnFiles(
  store: DaemonWorkflowStore & {
    readonly readToolName: string;
    readonly getRepository: () =>
      | Pick<ChatStateV2Repository, 'getState'>
      | undefined;
  },
): DaemonWorkflowTurnFiles {
  const open = async (
    scopeId: string,
    name: string,
  ): Promise<Extract<WorkflowAttachmentReadResult, { ok: true }> | null> => {
    const sealer = await store.access.sealer();
    const before = await checkWorkflowOwner(store, sealer, scopeId);
    const blob = await openWorkflowAttachmentBlob(
      sealer,
      { scopeId, owner: before.owner, name },
      await readSealedAttachment(
        join(store.dataRoot, WORKFLOW_ATTACHMENTS_ROOT_NAME, scopeId),
        name,
        WORKFLOW_ATTACHMENT_MAX_BYTES,
      ),
    );
    const after = await checkWorkflowOwner(store, sealer, scopeId);
    return blob &&
      after.owner === before.owner &&
      after.revision === before.revision
      ? { ok: true, metadata: blob.metadata, bytes: blob.bytes }
      : null;
  };
  const attachedTo = async ({
    workspaceId: projectId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): Promise<ReadonlySet<string>> => {
    const scope = { projectId, worktreeId };
    const state = await runWorkflowScopeHostWork([scope], () =>
      store
        .getRepository()
        ?.getState(scope, { chatIds: [chatId], fullTranscript: true }),
    );
    return new Set(
      (
        state?.tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? []
      ).flatMap(({ attachmentPaths }) =>
        workflowAttachmentNames(attachmentPaths),
      ),
    );
  };
  return {
    owner: async (scopeId) =>
      (await checkWorkflowOwner(store, await store.access.sealer(), scopeId))
        .owner,
    notice: async (scopeId, names) => {
      const files = await Promise.all(
        names.map(async (name) => {
          const file = await open(scopeId, name);
          if (!file) throw new Error('An attached file could not be opened.');
          return {
            blobId: name.slice(0, -WORKFLOW_ATTACHMENT_EXTENSION.length),
            filename: file.metadata.originalFilename,
            mimeType: file.metadata.mimeType,
            sizeBytes: file.metadata.sizeBytes,
          };
        }),
      );
      return workflowAttachmentNotice(files, store.readToolName);
    },
    read: async (scope, blobId) => {
      const name = `${blobId}${WORKFLOW_ATTACHMENT_EXTENSION}`;
      if (
        !WORKFLOW_ATTACHMENT_NAME.test(name) ||
        !(await attachedTo(scope)).has(name)
      )
        return { ok: false, reason: 'not_attached' };
      return (
        (await open(scope.worktreeId, name).catch(() => null)) ?? {
          ok: false,
          reason: 'unavailable',
        }
      );
    },
  };
}
