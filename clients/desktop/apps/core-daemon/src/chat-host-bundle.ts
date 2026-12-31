import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { InvalidStandaloneArchiveSnapshotError } from '@canopy/core-runtime/node/chat/history-archive-migration';
import {
  type CopiedChatFiles,
  type CopiedChatTab,
  stripPendingBind,
} from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { keepReturningChat } from './catalog-selection';
import { flatChatEntryId } from './chat-host-flat-split';
import {
  assertBundleTreeHasNoLinks,
  assertRawBundleStorageFormats,
  bundleStagingFolder,
  captureScopeForBundle,
  copyPortableHistory,
  installPreparedHistory,
  isBundleStagingId,
  openBundleStaging,
  openStagedPortableScope,
  removeBundleStaging,
  stageRawBundleScope,
  sweepBundleStaging,
  UnsafeBundleError,
  type PortableTransferAdmission,
} from './chat-host-ports';
import {
  CORE_CHAT_BUNDLE_INSTRUCTION_DEFINITIONS,
  type CoreChatBundleInstallResult,
  type CoreChatBundleMcpChoices,
} from '@canopy/protocol/canopy-core';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';

const SCOPE_FAMILIES = [
  { family: 'chats', suffix: '.json' },
  { family: 'chat-archives', suffix: '.json' },
  { family: 'chat-journals', suffix: '.jsonl' },
  { family: 'chat-storage-manifests', suffix: '.json' },
] as const;

export interface DaemonChatBundleModuleOptions {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop copies project bundles.',
      retry: { kind: 'never' },
    });
}

function invalidBundle(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.chat.bundle.invalidBundle',
    message,
    retry: { kind: 'never' },
  });
}

function failure(error: unknown, failed: string): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof InvalidStandaloneArchiveSnapshotError)
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.bundle.invalidArchive',
        message: `Invalid standalone archive snapshot: ${error.chatId}`,
        retry: { kind: 'never' },
      },
      error,
    );
  if (error instanceof UnsafeBundleError)
    return new CanopyOperationError(
      {
        kind: 'invalid_argument',
        code: 'core.chat.bundle.invalidBundle',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  return new CanopyOperationError(
    { kind: 'internal', message: failed, retry: { kind: 'never' } },
    error,
  );
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function requireHostFolder(path: string): Promise<void> {
  if (!isAbsolute(path) || !(await isDirectory(path)))
    throw invalidBundle('The folder could not be used.');
}

async function requireWorkspaceFolder(
  dataRoot: string,
  workspaceId: string,
): Promise<string> {
  if (!isValidId(workspaceId))
    throw invalidBundle('Invalid workspace identifier.');
  const workspaces = join(dataRoot, 'workspaces');
  const folder = join(workspaces, workspaceId);
  if (!(await isDirectory(workspaces)) || !(await isDirectory(folder)))
    throw new CanopyOperationError({
      kind: 'not_found',
      message: 'The project was not found.',
      retry: { kind: 'never' },
    });
  return folder;
}

async function scopeIdsIn(root: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const { family, suffix } of SCOPE_FAMILIES) {
    const directory = join(root, family);
    if (!(await isDirectory(directory))) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.endsWith(suffix) ||
        entry.name.includes('.conflict-') ||
        entry.name.includes('.backup')
      )
        continue;
      const id = entry.name.slice(0, -suffix.length);
      if (!isValidId(id)) throw invalidBundle('Invalid chat scope identifier.');
      ids.add(id);
    }
  }
  return ids;
}

interface StagedBundle {
  readonly version: 1;
  readonly scopeIds: readonly string[];
  readonly history: boolean;
}

function parseStagedBundle(raw: string): StagedBundle {
  const value: unknown = JSON.parse(raw);
  if (
    typeof value !== 'object' ||
    value === null ||
    Reflect.get(value, 'version') !== 1
  )
    throw new Error('Invalid staged bundle');
  const scopeIds: unknown = Reflect.get(value, 'scopeIds');
  const history: unknown = Reflect.get(value, 'history');
  if (
    !Array.isArray(scopeIds) ||
    !scopeIds.every((id) => typeof id === 'string' && isValidId(id)) ||
    typeof history !== 'boolean'
  )
    throw new Error('Invalid staged bundle');
  return { version: 1, scopeIds: scopeIds.map(String), history };
}

type StoredTab = Parameters<typeof stripPendingBind>[0];

type StagedTabsFile = Awaited<
  ReturnType<ChatStateV2Backend['state']>
>['tabsFile'];

function scopedTabsFile(
  file: StagedTabsFile,
  tabs: CopiedChatTab[],
  activeTabId = file.activeTabId,
): CopiedChatFiles['tabsFile'] {
  const ids = new Set(tabs.map((tab) => tab.id));
  const {
    lastActiveEditableChatId,
    pendingQuestions,
    pendingApprovals,
    ...rest
  } = file;
  const editable =
    lastActiveEditableChatId !== undefined &&
    tabs.some(
      (tab) =>
        tab.id === lastActiveEditableChatId &&
        tab.kind !== 'file' &&
        tab.readOnly !== true,
    );
  return {
    ...rest,
    tabs,
    activeTabId: ids.has(activeTabId) ? activeTabId : '',
    ...(editable && { lastActiveEditableChatId }),
    ...(pendingQuestions && {
      pendingQuestions: pendingQuestions.filter(({ chatId }) =>
        ids.has(chatId),
      ),
    }),
    ...(pendingApprovals && {
      pendingApprovals: pendingApprovals.filter(({ chatId }) =>
        ids.has(chatId),
      ),
    }),
  };
}

function rowCreatedAt(createdAt: string): string {
  return createdAt.length > 0 && createdAt.length <= 256
    ? createdAt
    : new Date().toISOString();
}

function importedTab(
  tab: StoredTab,
  keep: (tab: StoredTab) => StoredTab,
): CopiedChatTab {
  return stripPendingBind(
    keep({ ...tab, approvalMode: undefined, sessionApprovalRules: undefined }),
  );
}

export function keepFor(
  choices: CoreChatBundleMcpChoices | undefined,
): (tab: StoredTab) => StoredTab {
  if (!choices) return (tab) => tab;
  return keepReturningChat({
    serverKeys: choices.serverKeys,
    previous: choices.previous,
    next: choices.next,
    connectorScope: choices.next.connectorScope,
    global: choices.global,
  });
}

export function createDaemonChatBundleModule(
  options: DaemonChatBundleModuleOptions,
): RuntimeModule {
  const { dataRoot } = options;
  const ownership = options.ownershipRows ?? STORAGE_OWNERSHIP;
  const admission: PortableTransferAdmission = {
    writerPrincipal: 'daemon',
    ...(options.ownershipRows ? { ownershipRows: options.ownershipRows } : {}),
  };
  const swept = sweepBundleStaging(dataRoot, ownership).catch(() => 0);
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository)
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.chat.bundle.hostNotReady',
        message: 'The daemon chat state host is not ready.',
        retry: { kind: 'never' },
      });
    return repository;
  };
  const openStaging = (): Promise<{ id: string; folder: string }> =>
    openBundleStaging(dataRoot, ownership);
  const stagedFolder = async (id: string): Promise<string> => {
    if (!isBundleStagingId(id))
      throw invalidBundle('Invalid staging identifier.');
    const folder = await bundleStagingFolder(dataRoot, id);
    if (!folder)
      throw new CanopyOperationError({
        kind: 'not_found',
        code: 'core.chat.bundle.stagingNotFound',
        message: 'The prepared project was not found.',
        retry: { kind: 'never' },
      });
    return folder;
  };
  const dropStaging = (id: string): Promise<void> =>
    removeBundleStaging(dataRoot, id, ownership);
  const stagedState = (
    folder: string,
    scopeId: string,
  ): ReturnType<ChatStateV2Backend['state']> =>
    openStagedPortableScope(folder, scopeId, admission).state();
  const stagedScopeHolds = async (
    folder: string,
    scopeId: string,
    chatId: string,
  ): Promise<boolean> => {
    const { tabsFile, archivesFile } = await stagedState(folder, scopeId);
    const held = [
      ...tabsFile.tabs,
      ...archivesFile.archived.map((entry) => entry.tab),
    ].filter((tab) => tab.id === chatId);
    if (held.some((tab) => tab.kind === 'file'))
      throw invalidBundle(
        'A chat and a file in the project share an identifier.',
      );
    return held.length > 0;
  };
  const queues = new Map<string, Promise<unknown>>();
  const serialize = <T>(id: string, run: () => Promise<T>): Promise<T> => {
    const next = (queues.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(run);
    queues.set(id, next);
    const forget = (): void => {
      if (queues.get(id) === next) queues.delete(id);
    };
    next.then(forget, forget);
    return next;
  };

  return defineRuntimeModule({
    name: 'core.daemon.chat-bundle',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CHAT_BUNDLE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.chat.bundle.export': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          await swept;
          try {
            await requireHostFolder(params.destinationPath);
            const workspace = await requireWorkspaceFolder(
              dataRoot,
              params.workspaceId,
            );
            const repository = requireRepository();
            const scopeIds = new Set([
              COWORK_HOME_WORKTREE_ID,
              ...params.scopeIds,
              ...(await scopeIdsIn(workspace)),
            ]);
            for (const worktreeId of scopeIds)
              await repository.flushScope({
                projectId: params.workspaceId,
                worktreeId,
              });
            for (const worktreeId of scopeIds)
              await captureScopeForBundle(
                repository,
                { projectId: params.workspaceId, worktreeId },
                params.destinationPath,
              );
            let archivedChats = 0;
            const history = join(workspace, 'chat-history');
            if (await isPresent(history)) {
              await assertBundleTreeHasNoLinks(history);
              const staging = await openStaging();
              try {
                archivedChats = await copyPortableHistory(
                  history,
                  join(params.destinationPath, 'chat-history'),
                  false,
                  { stagingParent: staging.folder, admission },
                );
              } finally {
                await dropStaging(staging.id);
              }
            }
            return { scopes: scopeIds.size, archivedChats };
          } catch (error) {
            throw failure(error, "Couldn't export the project's chats.");
          }
        },
        'core.chat.bundle.prepare': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          await swept;
          await requireHostFolder(params.sourcePath).catch((error: unknown) => {
            throw failure(error, "Couldn't read the project bundle.");
          });
          const { id, folder } = await openStaging().catch((error: unknown) => {
            throw failure(error, "Couldn't prepare the project's chats.");
          });
          try {
            const source = params.sourcePath;
            const raw = join(folder, 'raw');
            await mkdir(raw);
            const copies: Array<{ from: string; to: string }> =
              params.layout === 'bundle'
                ? [
                    { from: join(source, 'chats'), to: join(raw, 'chats') },
                    {
                      from: join(source, 'chat-archives'),
                      to: join(raw, 'chat-archives'),
                    },
                  ]
                : [
                    {
                      from: join(source, 'chat-tabs.json'),
                      to: join(raw, 'chats', `${COWORK_HOME_WORKTREE_ID}.json`),
                    },
                  ];
            if (params.layout === 'bundle' && params.storageClosure)
              for (const family of [
                'chat-storage-v2',
                'chat-storage-manifests',
              ]) {
                if (!(await isDirectory(join(source, family))))
                  throw invalidBundle(
                    'Transcript bundle is missing its storage closure',
                  );
                copies.push({
                  from: join(source, family),
                  to: join(raw, family),
                });
              }
            for (const { from, to } of copies) {
              if (!(await isPresent(from))) continue;
              await assertBundleTreeHasNoLinks(from);
              await mkdir(dirname(to), { recursive: true });
              await cp(from, to, { recursive: true });
            }
            await assertRawBundleStorageFormats(raw);
            const scopeIds = await scopeIdsIn(raw);
            const portable = join(folder, 'portable');
            for (const scopeId of scopeIds)
              await stageRawBundleScope(raw, portable, scopeId, admission);
            let archivedChats = 0;
            const history = join(
              source,
              params.layout === 'bundle' ? 'chat-history' : 'history',
            );
            let hasHistory = false;
            if (await isPresent(history)) {
              await assertBundleTreeHasNoLinks(history);
              hasHistory = await isDirectory(history);
            }
            if (hasHistory)
              archivedChats = await copyPortableHistory(
                history,
                join(folder, 'chat-history'),
                true,
                { stagingParent: join(folder, 'work'), admission },
              );
            await rm(raw, { recursive: true, force: true });
            const staged: StagedBundle = {
              version: 1,
              scopeIds: [...scopeIds],
              history: hasHistory,
            };
            await writeFile(
              join(folder, 'bundle.json'),
              JSON.stringify(staged),
            );
            const homeChats: Array<{ chatId: string; createdAt: string }> = [];
            if (scopeIds.has(COWORK_HOME_WORKTREE_ID))
              for (const tab of (
                await stagedState(folder, COWORK_HOME_WORKTREE_ID)
              ).tabsFile.tabs) {
                if (tab.kind === 'file') continue;
                if (!isValidId(tab.id))
                  throw invalidBundle('Invalid chat identifier.');
                homeChats.push({
                  chatId: tab.id,
                  createdAt: rowCreatedAt(tab.createdAt),
                });
              }
            return {
              stagingId: id,
              scopes: scopeIds.size,
              archivedChats,
              homeChats,
            };
          } catch (error) {
            await dropStaging(id);
            throw failure(error, "Couldn't prepare the project's chats.");
          }
        },
        'core.chat.bundle.install': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          return await serialize(
            params.stagingId,
            async (): Promise<CoreChatBundleInstallResult> => {
              await swept;
              const folder = await stagedFolder(params.stagingId);
              const committedScopes = new Set<string>();
              const publishedAs = (
                scopeId: string,
              ): { onPublished: () => void } => ({
                onPublished: () => {
                  committedScopes.add(scopeId);
                },
              });
              let homeSplit: Array<{
                tab: StoredTab;
                entryId: string;
                held: boolean;
              }> = [];
              try {
                const workspace = await requireWorkspaceFolder(
                  dataRoot,
                  params.workspaceId,
                );
                const repository = requireRepository();
                const staged = parseStagedBundle(
                  await readFile(join(folder, 'bundle.json'), 'utf8'),
                );
                const keep = keepFor(params.mcpChoices);
                const stagedIds = new Set(staged.scopeIds);
                const workEntries: Array<{ id: string; createdAt: string }> =
                  [];
                let archivedChats = 0;
                let imported = 0;
                homeSplit = [];
                if (stagedIds.has(COWORK_HOME_WORKTREE_ID))
                  for (const tab of (
                    await stagedState(folder, COWORK_HOME_WORKTREE_ID)
                  ).tabsFile.tabs) {
                    if (tab.kind === 'file') continue;
                    const entryId = flatChatEntryId(
                      params.workspaceId,
                      COWORK_HOME_WORKTREE_ID,
                      tab.id,
                    );
                    if (!isValidId(entryId))
                      throw invalidBundle('Invalid chat identifier.');
                    homeSplit.push({
                      tab,
                      entryId,
                      held:
                        stagedIds.has(entryId) &&
                        (await stagedScopeHolds(folder, entryId, tab.id)),
                    });
                  }
                const order = [
                  ...staged.scopeIds.filter(
                    (id) => id !== COWORK_HOME_WORKTREE_ID,
                  ),
                  ...staged.scopeIds.filter(
                    (id) => id === COWORK_HOME_WORKTREE_ID,
                  ),
                ];
                for (const scopeId of order) {
                  const stagedScope = openStagedPortableScope(
                    folder,
                    scopeId,
                    admission,
                  );
                  const portable = stagedScope.store;
                  const state = await stagedScope.state();
                  let tabs = state.tabsFile.tabs;
                  let split = false;
                  if (scopeId === COWORK_HOME_WORKTREE_ID) {
                    for (const { tab, entryId, held } of homeSplit) {
                      workEntries.push({
                        id: entryId,
                        createdAt: rowCreatedAt(tab.createdAt),
                      });
                      if (held) continue;
                      imported += 1;
                      await repository.importScope(
                        { projectId: params.workspaceId, worktreeId: entryId },
                        portable,
                        {
                          tabsFile: scopedTabsFile(
                            state.tabsFile,
                            [importedTab(tab, keep)],
                            tab.id,
                          ),
                          archivesFile: { ...state.archivesFile, archived: [] },
                        },
                        {
                          merge: true,
                          fromOutside: true,
                          omitRecoveryEvidence: true,
                          ...publishedAs(entryId),
                        },
                        { format4Destination: 'any' },
                      );
                      committedScopes.add(entryId);
                    }
                    split = true;
                    tabs = [];
                  }
                  if (
                    tabs.length === 0 &&
                    state.archivesFile.archived.length === 0 &&
                    !(split && (await stagedScope.legacyEvidenceCount()) > 0)
                  )
                    continue;
                  imported += 1;
                  archivedChats += state.archivesFile.archived.length;
                  await repository.importScope(
                    { projectId: params.workspaceId, worktreeId: scopeId },
                    portable,
                    {
                      tabsFile: scopedTabsFile(
                        state.tabsFile,
                        tabs.map((tab) => importedTab(tab, keep)),
                      ),
                      archivesFile: {
                        ...state.archivesFile,
                        archived: state.archivesFile.archived.map((entry) => ({
                          ...entry,
                          tab: importedTab(entry.tab, keep),
                        })),
                      },
                    },
                    {
                      ...(split ? { merge: true } : {}),
                      fromOutside: true,
                      ...publishedAs(scopeId),
                    },
                    { format4Destination: 'unused' },
                  );
                  committedScopes.add(scopeId);
                }
                if (staged.history)
                  await installPreparedHistory(
                    join(folder, 'chat-history'),
                    join(workspace, 'chat-history'),
                  );
                return { scopes: imported, archivedChats, workEntries };
              } catch (error) {
                const typed = failure(
                  error,
                  "Couldn't import the project's chats.",
                );
                throw new CanopyOperationError(
                  {
                    ...typed.payload,
                    ...(typed.payload.code === undefined && {
                      code: 'core.chat.bundle.installFailed',
                    }),
                    details: {
                      committedWorkEntryIds: homeSplit
                        .map(({ entryId }) => entryId)
                        .filter((id) => committedScopes.has(id)),
                    },
                  },
                  typed,
                );
              } finally {
                await dropStaging(params.stagingId);
              }
            },
          );
        },
        'core.chat.bundle.discard': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          if (!isBundleStagingId(params.stagingId))
            throw invalidBundle('Invalid staging identifier.');
          return await serialize(params.stagingId, async () => {
            await swept;
            await dropStaging(params.stagingId);
            return { discarded: true as const };
          });
        },
      },
      streams: {},
    },
  });
}
