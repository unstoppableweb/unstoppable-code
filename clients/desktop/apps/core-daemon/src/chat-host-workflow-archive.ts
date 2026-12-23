import { basename, isAbsolute, join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type {
  ChatStateV2Repository,
  ChatStateV2RepositoryOptions,
} from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
import type {
  CanopySchemaOutput,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { countTurns } from './chat-host-archive';
import type { PersistedChatTab } from './chat-host-ports';

/*
 * CAN-6995 (boss ruling, push 12): the workflow assistant Library archive.
 * Under the agent host flip Electron main builds no chat state service, so
 * its pipeline editor sends the archive here. Electron main keeps what it
 * owns: its sealed workflow chat registry (the Library binding check, the
 * archive scope it resolves or creates, and the Library's retirement after
 * this answers) and the workflow attachment blobs (legacy rows it copies
 * between the two scopes itself). The daemon reads the Library scope's chats
 * and writes them, read-only and archived, into the archive scope, under the
 * workflow assistant chat root with its own vault copy of the workflow data
 * keys (chat-host-ports.ts installDaemonWorkflowChatSealing); no key, path
 * or storage byte crosses the wire, only scope ids and blob names.
 *
 * Two calls with the same op, as ChatStateService.copyWorkflowLibraryArchive
 * ran in one: a plan without `archiveScopeId` writes nothing and names the
 * attachments the archive needs (or answers `empty`, so no archive scope is
 * created for an empty Library); the apply with `archiveScopeId` writes the
 * archive once the caller copied those attachments, rewriting each message's
 * attachment paths to the archive scope's blobs. The daemon runs no workflow
 * turns, so there is no live runtime to settle first; the archive carries
 * tabs only, never the Library's runtime records.
 */

type Definitions = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
export type WorkflowArchiveParams = CanopySchemaOutput<
  Definitions['core.chat.scope.workflowArchive']['params']
>;
export type WorkflowArchiveResult = CanopySchemaOutput<
  Definitions['core.chat.scope.workflowArchive']['result']
>;

/** Electron main's workflow attachment root (workflow_assistant_attachments). */
const WORKFLOW_ATTACHMENTS_ROOT_NAME = 'workflow-assistant-attachments-v1';
const WORKFLOW_ATTACHMENT_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cwfblob$/;

export interface WorkflowArchiveOptions {
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** The compiled ownership rows the chat host was composed with. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * Builds the per-call repository over the workflow chat root. The daemon
   * chat host composes it (chat-host.ts), so the chat host stays the one
   * discovered chat storage writer composition, and fixes its writer and
   * format policy there (the daemon never promotes, R0-F6).
   */
  readonly createRepository: (options: {
    readonly ownershipRows: readonly StorageOwnershipRow[];
    readonly resolvePaths: NonNullable<
      ChatStateV2RepositoryOptions['resolvePaths']
    >;
  }) => ChatStateV2Repository;
}

function invalidArchive(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

/** The workflow assistant scope's legacy paths, as Electron main resolves them. */
function workflowScopePaths(
  dataRoot: string,
  scopeId: string,
): { tabs: string; archives: string; journal: string } {
  const root = join(dataRoot, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
  return {
    tabs: join(root, 'chats', `${scopeId}.json`),
    archives: join(root, 'chat-archives', `${scopeId}.json`),
    journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
  };
}

function withoutRole(tab: PersistedChatTab): PersistedChatTab {
  const { role: _role, ...roleFree } = tab;
  void _role;
  return roleFree;
}

/** The Library's chats as archive entries, as main's copy builds them. */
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

/**
 * The workflow Library archive handler body. The caller binds it to its
 * idempotency key and the `core.chat.host` grant (chat-host-scope.ts).
 */
export async function runWorkflowArchive(
  options: WorkflowArchiveOptions,
  params: WorkflowArchiveParams,
  requestKey: string,
): Promise<WorkflowArchiveResult> {
  const attachmentsRoot = join(
    options.dataRoot,
    WORKFLOW_ATTACHMENTS_ROOT_NAME,
  );
  const blobPath = (scopeId: string, name: string): string =>
    join(attachmentsRoot, scopeId, name);
  const repository = options.createRepository({
    ownershipRows: options.ownership,
    resolvePaths: (
      scope,
    ): { tabs: string; archives: string; journal: string } =>
      workflowScopePaths(options.dataRoot, scope.worktreeId),
  });
  try {
    const source = {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: params.sourceScopeId,
    };
    const { tabsFile, archivesFile } = await repository.getState(source, {
      chatIds: [],
    });
    const archived = archivedEntries(tabsFile.tabs, archivesFile.archived);
    if (archived.length === 0) return { outcome: 'empty' };

    // Every attachment a Library message references, inside its own scope.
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
              !isAbsolute(path) ||
              resolve(blobPath(params.sourceScopeId, name)) !== resolve(path)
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
      return blobPath(archiveScopeId, name);
    };
    // Checked before the write, so a missing copy writes nothing.
    for (const path of sourcePaths.keys()) archivePath(path);

    await repository.copyChats(
      source,
      { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: archiveScopeId },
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
      (message) => ({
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
      }),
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
  } finally {
    // The scopes stay Electron main's to reopen: no writer lock outlives this.
    await repository.drainAll();
  }
}
