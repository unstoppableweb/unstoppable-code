import { basename, isAbsolute, join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import { WorkflowLibraryArchivePermit } from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { DaemonWorkflowRecordSealerFactory } from '@canopy/core-runtime/node/vault/workflow-vault-keys';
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
import { isActiveLibraryWithOwnArchive } from './chat-host-workflow-owner';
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
  readonly sealer?: DaemonWorkflowRecordSealerFactory;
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

export async function archivedLibraryChats(
  repository: ChatStateV2Repository,
  { sourceScopeId, archiveScopeId }: WorkflowArchiveParams,
): Promise<'none' | 'some' | 'all' | undefined> {
  if (archiveScopeId === undefined) return undefined;
  const [source, archive] = [sourceScopeId, archiveScopeId].map(
    (worktreeId) => ({ projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId }),
  );
  if (!source || !archive) return undefined;
  return runWorkflowScopeHostWork([source, archive], async () => {
    const library = await repository.getState(source, { chatIds: [] });
    const { archivesFile } = await repository.getState(archive, {
      chatIds: [],
    });
    const held = new Set(archivesFile.archived.map(({ tab }) => tab.id));
    const chats = [
      ...library.tabsFile.tabs,
      ...library.archivesFile.archived.map(({ tab }) => tab),
    ].filter(({ kind }) => kind !== 'file');
    const count = chats.filter(({ id }) => held.has(id)).length;
    if (count === 0) return 'none';
    return count === chats.length ? 'all' : 'some';
  });
}

async function libraryArchivePermit(
  { dataRoot, sealer }: WorkflowArchiveOptions,
  source: ChatScopeKey,
  archive: ChatScopeKey,
): Promise<WorkflowLibraryArchivePermit | undefined> {
  if (!sealer) return undefined;
  try {
    const allowed = await isActiveLibraryWithOwnArchive(
      dataRoot,
      sealer,
      source.worktreeId,
      archive.worktreeId,
    );
    if (!allowed) return undefined;
  } catch (error) {
    process.stderr.write(
      `[chat-scope] Reading the record of a workflow Library failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return undefined;
  }
  return WorkflowLibraryArchivePermit.issue(source, archive);
}

async function archiveLibrary(
  options: WorkflowArchiveOptions,
  params: WorkflowArchiveParams,
  requestKey: string,
): Promise<WorkflowArchiveResult> {
  const { dataRoot, repository } = options;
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
  if (!(await repository.archiveHoldsEveryChat(source, archive, inArchive))) {
    const libraryArchive = await libraryArchivePermit(options, source, archive);
    const lacking =
      libraryArchive &&
      (await repository.chatsArchiveLacks(source, archive, inArchive));
    const missing = lacking
      ? archived.filter(({ tab }) => lacking.has(tab.id))
      : archived;
    await repository.copyChats(
      source,
      archive,
      {
        tabsFile: { version: 1, activeTabId: '', tabs: [] },
        archivesFile: {
          version: 1,
          archived: missing.map((entry) => ({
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
      {
        requestKey,
        ...(libraryArchive && {
          format4Destination: 'any' as const,
          libraryArchive,
        }),
      },
    );
    if (
      missing.length < archived.length &&
      !(await repository.archiveHoldsEveryChat(source, archive, inArchive))
    )
      throw new Error('The workflow Library archive is not complete.');
  }
  return {
    outcome: 'applied',
    archivedChatIds: archived.map(({ tab }) => tab.id),
  };
}
