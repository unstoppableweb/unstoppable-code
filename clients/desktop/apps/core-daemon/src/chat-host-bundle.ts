import { createHash } from 'node:crypto';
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
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { keepReturningChat } from './catalog-selection';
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

/*
 * CAN-6995 (boss rulings 2a-1, 2a-2, 2a-3): `core.chat.bundle.*` on
 * core-daemon, the chat storage writes of a project bundle's export and
 * import. Electron main writes none of them.
 *
 * Every private copy lives in the bundle staging area,
 * `<data>/chat-bundle-staging/{stagingId}`, outside every workspace: a
 * prepared import waits there before its workspace exists, so an invalid
 * archive creates nothing. A staging folder is removed when its operation
 * fails, when it is installed or discarded, and at daemon start (an orphan a
 * crash left).
 */

/** The chat file families whose names are chat scope ids. */
const SCOPE_FAMILIES = [
  { family: 'chats', suffix: '.json' },
  { family: 'chat-archives', suffix: '.json' },
  { family: 'chat-journals', suffix: '.jsonl' },
  { family: 'chat-storage-manifests', suffix: '.json' },
] as const;

export interface DaemonChatBundleModuleOptions {
  /** The canonical daemon data root. */
  readonly dataRoot: string;
  /** The composed chat repository, once the chat host starts. */
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Test seam: the ownership rows to admit writes under. */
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

/** Every failure is typed; only fixed text or a chat id reaches the wire. */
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

/** A folder the desktop named: absolute, a real folder, never a link. */
async function requireHostFolder(path: string): Promise<void> {
  if (!isAbsolute(path) || !(await isDirectory(path)))
    throw invalidBundle('The folder could not be used.');
}

/** `<data>/workspaces/{id}`, every part a real folder. */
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

/** The chat scope ids a folder's chat files name. */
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

/** The stored tab shape the import reads. */
type StoredTab = Parameters<typeof stripPendingBind>[0];

/**
 * The Work Entry a legacy flat home chat becomes: its own id, unless it
 * collides with the home slot itself (cowork-work-entry-migration.ts
 * `migratedLegacySlotEntryId`).
 */
function homeChatEntryId(workspaceId: string, chatId: string): string {
  if (chatId !== COWORK_HOME_WORKTREE_ID) return chatId;
  const hash = createHash('sha256')
    .update(`${workspaceId}\n${COWORK_HOME_WORKTREE_ID}`)
    .digest('hex')
    .slice(0, 24);
  return `migrated-${COWORK_HOME_WORKTREE_ID}-${hash}`;
}

/** The tabs file a scope keeps for `tabs`: its own chats' metadata only. */
type StagedTabsFile = Awaited<
  ReturnType<ChatStateV2Backend['state']>
>['tabsFile'];

/**
 * Push 6 (M2): a split scope's tabs file. Selection and pending records
 * name only the chats the scope keeps, so the chat state invariants hold
 * on its later writes (chat-state-reducer.ts).
 */
function scopedTabsFile(
  file: StagedTabsFile,
  tabs: StagedTabsFile['tabs'],
  activeTabId = file.activeTabId,
): StagedTabsFile {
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

/** A row's creation time, as the result carries it. */
function rowCreatedAt(createdAt: string): string {
  return createdAt.length > 0 && createdAt.length <= 256
    ? createdAt
    : new Date().toISOString();
}

/** A tab as an import keeps it: no approval choices, no pending bind. */
function importedTab(
  tab: StoredTab,
  keep: (tab: StoredTab) => StoredTab,
): StoredTab {
  return stripPendingBind(
    keep({ ...tab, approvalMode: undefined, sessionApprovalRules: undefined }),
  );
}

/** The request's MCP choices as the shared rewrite takes them. */
function keepFor(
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

/**
 * The `core.chat.bundle.*` module. Its staging area is swept when the module
 * starts (see `sweepBundleStaging`).
 */
export function createDaemonChatBundleModule(
  options: DaemonChatBundleModuleOptions,
): RuntimeModule {
  const { dataRoot } = options;
  const ownership = options.ownershipRows ?? STORAGE_OWNERSHIP;
  const admission: PortableTransferAdmission = {
    writerPrincipal: 'daemon',
    ...(options.ownershipRows ? { ownershipRows: options.ownershipRows } : {}),
  };
  // 2a-3: orphans a stopped daemon left go when the module starts, before
  // any operation is served. A sweep that fails leaves them for the next start.
  const swept = sweepBundleStaging(dataRoot, ownership).catch(() => 0);
  const requireRepository = (): ChatStateV2Repository => {
    const repository = options.getRepository();
    // Push 8 (S4): a definite refusal before anything is written. An
    // `unavailable` that is never retried reads as an unknown outcome to a
    // keyed write, so the desktop would keep rows for chats never imported.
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
  /** A staged portable scope's state. */
  const stagedState = (
    folder: string,
    scopeId: string,
  ): ReturnType<ChatStateV2Backend['state']> =>
    openStagedPortableScope(folder, scopeId, admission).state();
  /**
   * Whether a staged scope holds this chat, live or archived (M3). A file
   * tab under the chat's id is no chat: that collision refuses the bundle
   * (push 7 M3), before the install writes anything.
   */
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
  // Push 6 (S3b): every install and discard of one staging id runs on one
  // chain, entered before the operation awaits anything, so two that start
  // together still run one after the other: a discard never removes a
  // folder an install is importing from, and a second install finds the
  // staging the first removed.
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
            // A commit is durable in the journal before the idle checkpoint
            // writes the portable files, so every scope is flushed first.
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
            // Refuse storage this build cannot open before anything else.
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
            // Push 6 (S4): the flat home chats the install will split, so the
            // desktop records their Work Entry rows before it installs.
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
          // Entered before the first await (S3b).
          return await serialize(
            params.stagingId,
            async (): Promise<CoreChatBundleInstallResult> => {
              await swept;
              const folder = await stagedFolder(params.stagingId);
              // Push 8 (S4): a scope counts once its import's recovery
              // journal is published, not when the import resolves: from
              // publication on, recovery may apply it, so its row stays.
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
                // Push 7 (M3): every flat home chat is classified before the
                // first import, so a refused bundle writes nothing.
                homeSplit = [];
                if (stagedIds.has(COWORK_HOME_WORKTREE_ID))
                  for (const tab of (
                    await stagedState(folder, COWORK_HOME_WORKTREE_ID)
                  ).tabsFile.tabs) {
                    if (tab.kind === 'file') continue;
                    const entryId = homeChatEntryId(params.workspaceId, tab.id);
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
                // Push 6 (M3): the home scope goes last, so a founding chat
                // merges into an entry scope already imported.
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
                  // Push 5 (I2/S2): a legacy bundle's flat home chats become Work
                  // Entries here, in the daemon's own storage, one entry per chat
                  // under its founding chat's id, before the import reports
                  // success (cowork-work-entry-migration.ts did this through
                  // main's chat state, which main no longer builds). The home
                  // slot keeps its archives; its file tabs go, as the split
                  // removed them. A chat whose entry the bundle already carries
                  // is left to that entry.
                  if (scopeId === COWORK_HOME_WORKTREE_ID) {
                    for (const { tab, entryId, held } of homeSplit) {
                      workEntries.push({
                        id: entryId,
                        createdAt: rowCreatedAt(tab.createdAt),
                      });
                      // Push 6 (M3): a staged entry of that id is left to carry
                      // the chat only when it holds it, live or archived;
                      // otherwise the chat merges in beside what it holds.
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
                        // Only this chat of the home scope's copy. Push 7 (M2):
                        // the home scope's legacy evidence holds every home
                        // chat's files, so it stays with the home scope.
                        {
                          merge: true,
                          omitRecoveryEvidence: true,
                          ...publishedAs(entryId),
                        },
                      );
                      committedScopes.add(entryId);
                    }
                    split = true;
                    tabs = [];
                  }
                  // An empty scope imports nothing: no store is created for it,
                  // unless a split home scope keeps legacy evidence (M2).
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
                    // A split home scope takes only the chats left in it.
                    {
                      ...(split ? { merge: true } : {}),
                      ...publishedAs(scopeId),
                    },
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
                // Push 7 (S4): scopes commit one by one, so a failed install
                // names the split Work Entries whose scopes it did commit, or
                // whose journal it published (push 8); the desktop keeps
                // exactly their registry rows.
                const typed = failure(
                  error,
                  "Couldn't import the project's chats.",
                );
                throw new CanopyOperationError(
                  {
                    ...typed.payload,
                    // A definite answer: an uncoded internal error would read
                    // as an unknown outcome to the desktop.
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
          // Never under an install still importing from it (S3, S3b).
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
