import { basename, isAbsolute, join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  WORKFLOW_ATTACHMENT_NAME,
  WORKFLOW_ATTACHMENTS_ROOT_NAME,
} from '@canopy/core-runtime/node/workflow/attachment-blobs';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type {
  CanopySchemaOutput,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { countTurns } from './chat-host-archive';
import type { PersistedChatTab } from './chat-host-ports';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';

type Definitions = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
type PersistedChatMessage = PersistedChatTab['messages'][number];
export type WorkflowArchiveParams = CanopySchemaOutput<
  Definitions['core.chat.scope.workflowArchive']['params']
>;
export type WorkflowArchiveResult = CanopySchemaOutput<
  Definitions['core.chat.scope.workflowArchive']['result']
>;

export interface WorkflowArchiveOptions {
  readonly dataRoot: string;
  readonly repository: ChatStateV2Repository;
}

function invalidArchive(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

function withoutRole(tab: PersistedChatTab): PersistedChatTab {
  const { role: _role, ...roleFree } = tab;
  void _role;
  return roleFree;
}

function archivedEntries(
  tabs: readonly PersistedChatTab[],
  archived: readonly {
    readonly tab: PersistedChatTab;
    readonly archivedAt: string;
    readonly turnCount: number;
    readonly unread?: boolean;
  }[],
): {
  tab: PersistedChatTab;
  archivedAt: string;
  turnCount: number;
  unread?: boolean;
}[] {
  const readOnlyTab = (tab: PersistedChatTab): PersistedChatTab => {
    const copy = { ...tab, readOnly: true };
    delete copy.inputDelivery;
    return copy;
  };
  const archivedAt = new Date().toISOString();
  return [
    ...archived
      .filter(({ tab }) => tab.kind !== 'file')
      .map(({ tab, archivedAt: at, turnCount, unread }) => ({
        tab: readOnlyTab(tab),
        archivedAt: at,
        turnCount,
        ...(unread === undefined ? {} : { unread }),
      })),
    ...tabs
      .filter((tab) => tab.kind !== 'file')
      .map((tab) => ({
        tab: readOnlyTab(tab),
        archivedAt,
        turnCount: countTurns(tab),
        ...(tab.unread === undefined ? {} : { unread: tab.unread }),
      })),
  ];
}

export function runWorkflowArchive(
  options: WorkflowArchiveOptions,
  params: WorkflowArchiveParams,
  requestKey: string,
): Promise<WorkflowArchiveResult> {
  return runWorkflowScopeHostWork(
    [params.sourceScopeId, params.archiveScopeId ?? params.sourceScopeId].map(
      (worktreeId) => ({ projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId }),
    ),
    () => archiveLibrary(options, params, requestKey),
  );
}

async function archiveLibrary(
  { dataRoot, repository }: WorkflowArchiveOptions,
  params: WorkflowArchiveParams,
  requestKey: string,
): Promise<WorkflowArchiveResult> {
  const attachmentsRoot = join(dataRoot, WORKFLOW_ATTACHMENTS_ROOT_NAME);
  const blobPath = (scopeId: string, name: string): string =>
    join(attachmentsRoot, scopeId, name);
  const source = {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: params.sourceScopeId,
  };
  const { tabsFile, archivesFile } = await repository.getState(source, {
    chatIds: [],
  });
  const archived = archivedEntries(tabsFile.tabs, archivesFile.archived);
  if (archived.length === 0) return { outcome: 'empty' };

  const sourcePaths = new Map<string, string>();
  for (const { tab } of archived) {
    let before: number | undefined;
    let revision: number | undefined;
    do {
      const page = await repository.page(source, tab.id, before, revision);
      for (const message of page.messages) {
        for (const path of [
          ...(message.attachmentPaths ?? []),
          ...(message.attachmentPromptContexts ?? []).map(
            (context) => context.attachmentPath,
          ),
        ]) {
          if (sourcePaths.has(path)) continue;
          const name = basename(path);
          if (
            !WORKFLOW_ATTACHMENT_NAME.test(name) ||
            (path !== name &&
              (!isAbsolute(path) ||
                resolve(blobPath(params.sourceScopeId, name)) !==
                  resolve(path)))
          )
            throw invalidArchive(
              'A Library chat attachment is outside its original scope.',
            );
          sourcePaths.set(path, name);
        }
      }
      before = page.before;
      revision = page.transcriptRevision;
    } while (before !== undefined);
  }
  const names = [...new Set(sourcePaths.values())].sort();
  if (params.archiveScopeId === undefined)
    return { outcome: 'planned', attachmentNames: names };

  const archiveScopeId = params.archiveScopeId;
  const copied = new Set(params.attachmentNames ?? []);
  const archivePath = (path: string): string => {
    const name = sourcePaths.get(path);
    if (name === undefined || !copied.has(name))
      throw invalidArchive(
        'A Library chat attachment could not be copied into its archive.',
      );
    return path === name ? name : blobPath(archiveScopeId, name);
  };
  for (const path of sourcePaths.keys()) archivePath(path);

  const archive = {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: archiveScopeId,
  };
  const inArchive = (message: PersistedChatMessage): PersistedChatMessage => ({
    ...message,
    ...(message.attachmentPaths
      ? { attachmentPaths: message.attachmentPaths.map(archivePath) }
      : {}),
    ...(message.attachmentPromptContexts
      ? {
          attachmentPromptContexts: message.attachmentPromptContexts.map(
            (context) => ({
              ...context,
              attachmentPath: archivePath(context.attachmentPath),
            }),
          ),
        }
      : {}),
  });
  if (!(await repository.archiveHoldsEveryChat(source, archive, inArchive)))
    await repository.copyChats(
      source,
      archive,
      {
        tabsFile: { version: 1, activeTabId: '', tabs: [] },
        archivesFile: {
          version: 1,
          archived: archived.map((entry) => ({
            ...entry,
            tab: stripPendingBind(withoutRole(entry.tab)),
          })),
        },
      },
      undefined,
      inArchive,
      undefined,
      undefined,
      undefined,
      'move',
      { requestKey },
    );
  return {
    outcome: 'applied',
    archivedChatIds: archived.map(({ tab }) => tab.id),
  };
}
