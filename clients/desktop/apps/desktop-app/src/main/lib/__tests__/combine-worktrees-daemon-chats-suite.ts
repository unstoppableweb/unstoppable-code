import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatDelegationLogs,
  type DelegationRun,
} from '@canopy/core-runtime/node/chat/storage/chat-delegation-log';
import { ipcMain } from 'electron';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  IPC_CHANNELS,
  type AdhocExistingWorktreeCombineResponse,
  type AdhocMultiRepoCombineResponse,
  type ChatAdhocMigrateTabsRequest,
  type ChatAdhocMigrateTabsResponse,
  type ChatStateSnapshot,
  type ClaudeTerminalTurnState,
  type SidebarItem,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  CoreChatTabsAdhocMigrateParamsSchema,
  CoreChatTabsAdhocMigrateResultSchema,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyCallerDescriptor,
  CoreChatTabsAdhocMigrateParams,
  CoreChatTabsAdhocMigrateResult,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import type { AgentDelegationTranscriptItem } from '@canopy/protocol/delegation';
import type { Descendant } from 'slate';
import { runningBackgroundDelegate } from '../../../../../core-daemon/src/__tests__/format4-archive-fixtures';
import type * as ChatDraftStorageModule from '../../../renderer/src/lib/chatDraftStorage';
import type { InsertChatTextDetail } from '../../../renderer/src/lib/editorSelectionContext';
import type * as ChatStoreModule from '../../../renderer/src/stores/chatStore';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import { withWindow } from '../../canopy-runtime/__tests__/scheduled-send-time-window-suite';
import * as migrateRoute from '../../canopy-runtime/daemon-chat-adhoc-migrate-route';
import type { CodexThreadForkRequest } from '../../canopy-runtime/daemon-codex-thread-fork-route';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import {
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import * as scopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import {
  createChatScopeSplitRoute,
  setChatScopeSplitRouteForTests,
} from '../../canopy-runtime/daemon-chat-scope-split-route';
import * as sessionsRoute from '../../canopy-runtime/daemon-chat-sessions-route';
import { daemonChatSnapshot } from '../../canopy-runtime/daemon-chat-view';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { resetChatStateServiceForTests } from '../../services/chat-state-service';
import * as sessionScope from '../../services/session-chat-scope-reads';
import { installSplitLockKeyResolver } from '../../services/split-lock-keys';
import * as combineChats from '../adhoc-combine-chats';
import * as combineCore from '../adhoc-combine-core';
import { combineWorktreeWithExistingWorktree } from '../adhoc-existing-worktree-join';
import { combineWorktreeWithWorkspace } from '../adhoc-multi-repo-workspaces';
import * as github from '../github-poller';
import { restoreArchivedContainer } from '../archived-container-restore';
import { readArchivedContainerManifest } from '../archived-containers';
import * as git from '../git';
import * as combineGuard from '../org-shared-multi-repo-legacy-guard';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getCombineJournalsDir,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspaceIndexFilePath,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import {
  readAllSidebarItems,
  refreshWorkspaceRegistries,
} from '../sidebar-items';
import * as compositionOperation from '../w5-composition-operation';
import * as compositionRecords from '../workspace-composition-records';
import { splitTemporaryWorkspaceWorktree } from '../split-temporary-workspace';
import * as splitRecords from '../split-temporary-workspace-records';
import * as splitItems from '../split-temporary-workspace-items';
import * as terminalDrivenChat from '../terminal-driven-chat';
import * as workspacePersistence from '../workspace-persistence';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import { reconcileExternalWorktreeSnapshot } from '../worktree-registry-reconciliation';
import {
  archiveSingleRepoWorktree,
  createMultiRepoWorktree,
  createSingleRepoWorktree,
} from '../worktree-service';
import { pendingWorktreeDataPurges } from '../worktree-data-purge-queue';
import {
  chat,
  startDaemonChats,
  writeJson,
  type DaemonChats,
  type Scope,
} from './archive-restore-daemon-chats-suite';
import {
  isStored,
  refuseWipes,
  saidOnDisk,
} from './fixtures/refused-chat-wipes';
import { registerCombinableRepositories } from './fixtures/combinable-repositories';
import {
  GENERIC_FAILURE,
  inReleaseBuild,
} from './fixtures/release-build-error';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';

const TIMEOUT_MS = 120_000;
const APP = 'combine-app';
const TOOLS = 'combine-tools';
const LIB = 'combine-lib';
const SUITE = 'combine-suite';
const LEFT = 'combine-left';
const RIGHT = 'combine-right';
const LEFT_OWN = 'combine-left-own';
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

const { readWorkspaceWorktrees } = workspacePersistence;

type CopyChats = ChatStateV2Repository['copyChats'];
type Way = 'add' | 'join' | 'absorb';
type Shared = typeof LEFT | typeof RIGHT;

export function registerCombineWorktreesDaemonChatsSuite(): void {
  describe('Combine keeps every chat while core-daemon owns chat storage', () => {
    const createCombinableRepository =
      registerCombinableRepositories(TIMEOUT_MS);
    let root = '';
    let originalDataDir: string | undefined;
    let uninstallRowSource: () => void;
    let closeW5Store: (() => Promise<void>) | undefined;
    let runtime: DesktopCanopyDispatcher;
    let daemon: DaemonChats;
    let worktrees: Record<typeof APP | typeof TOOLS | typeof SUITE, Scope>;
    const refused = new Set<string>();
    const copiedInto: Scope[] = [];
    let duringCopy: ((projectId: string) => void) | undefined;
    let afterCopy: ((projectId: string) => Promise<void>) | undefined;
    let listUnavailable = false;
    let sessionsRouteEnabled = true;
    let idleUnanswered = false;
    const idleAnswers = new Map<string, number>();
    let afterIdleAnswer:
      | ((projectId: string, nth: number) => Promise<void>)
      | undefined;
    const terminals = new Map<string, ClaudeTerminalTurnState>();
    let terminalsUnreadable = false;
    const codexThreads = new Map<string, string | undefined>();
    const idleMoves = new Map<string, number>();
    let afterIdleMove: ((projectId: string, nth: number) => void) | undefined;

    let create: {
      allowBaseBranchNetwork: boolean;
      startPostCreateSetup: boolean;
      seedPanelLayoutMode: boolean;
      deferGitSetup: boolean;
    };
    const isMultiRepo = (projectId: string): boolean =>
      [SUITE, LEFT, RIGHT].includes(projectId);

    beforeAll(() => {
      uninstallRowSource = installDesktopWorktreeRowSource();
    });
    afterAll(() => {
      uninstallRowSource();
    });

    beforeEach(async () => {
      refused.clear();
      copiedInto.length = 0;
      duringCopy = undefined;
      afterCopy = undefined;
      listUnavailable = false;
      sessionsRouteEnabled = true;
      idleUnanswered = false;
      idleAnswers.clear();
      afterIdleAnswer = undefined;
      terminals.clear();
      terminalsUnreadable = false;
      idleMoves.clear();
      afterIdleMove = undefined;
      codexThreads.clear();
      root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-combine-chats-')),
      );
      const repos = path.join(root, 'repos');
      await mkdir(repos);
      originalDataDir = process.env.CANOPY_DATA_DIR;
      const dataRoot = path.join(root, 'data');
      process.env.CANOPY_DATA_DIR = dataRoot;
      const projects = [APP, TOOLS, LIB, SUITE, LEFT, RIGHT];
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: projects.map((id, order) => ({
          id,
          name: id,
          type: isMultiRepo(id) ? 'multi-repo' : 'single-repo',
          color: 'blue',
          collapsed: false,
          order,
        })),
      });
      const clones = new Map<string, string>();
      clones.set(LEFT_OWN, await createCombinableRepository(repos, LEFT_OWN));
      for (const id of [APP, TOOLS, LIB]) {
        const repoPath = await createCombinableRepository(repos, id);
        clones.set(id, repoPath);
        await writeJson(getWorkspaceConfigPath(id), {
          version: 1,
          type: 'single-repo',
          repoPath,
        });
      }
      await writeJson(getWorkspaceConfigPath(SUITE), {
        version: 1,
        type: 'multi-repo',
        repos: [
          {
            id: 'member',
            name: 'member',
            repoPath: await createCombinableRepository(repos, 'member'),
          },
        ],
      });
      for (const [id, own] of [
        [LEFT, LEFT_OWN],
        [RIGHT, LIB],
      ])
        await writeJson(getWorkspaceConfigPath(id), {
          version: 1,
          type: 'multi-repo',
          repos: [
            { id: 'member', name: TOOLS, repoPath: clones.get(TOOLS) },
            { id: own, name: own, repoPath: clones.get(own) },
          ],
        });
      closeW5Store = await installRoutedW5GoldenStore();
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      await refreshWorkspaceRegistries();
      daemon = await startDaemonChats(dataRoot);

      const realScopeRoute = scopeRoute.createChatScopeRoute;
      jest
        .spyOn(scopeRoute, 'createChatScopeRoute')
        .mockImplementation((options) =>
          realScopeRoute({ ...options, daemon: daemon.write }),
        );
      setChatScopeDeletionForTests(
        createChatScopeDeletion({
          route: () => scopeRoute.createChatScopeRoute(),
          revokeScopeSecrets: () => Promise.resolve(),
        }),
      );
      const moveOnDaemon = async (
        _operation: string,
        params: CoreChatTabsAdhocMigrateParams,
      ): Promise<CoreChatTabsAdhocMigrateResult> => {
        const commits =
          params.admitOnly !== true &&
          params.releaseAdmission !== true &&
          params.undoTabIds === undefined;
        const moved = await daemon.migrate(params);
        if (commits && params.requireIdleSource === true) {
          const { workspaceId } = params.source;
          const nth = (idleMoves.get(workspaceId) ?? 0) + 1;
          idleMoves.set(workspaceId, nth);
          afterIdleMove?.(workspaceId, nth);
        }
        return moved;
      };
      const overDaemon = (
        options?: migrateRoute.ChatAdhocMigrateRouteOptions,
      ): migrateRoute.ChatAdhocMigrateRouteOptions => ({
        caller: WINDOW,
        ...options,
        route: () => 'daemon',
        isPrimaryChat: () => false,
        forkCodexThread: forkThread,
        session: () => Promise.resolve({ instruction: moveOnDaemon }),
      });
      const realCheck = migrateRoute.checkDaemonChatMoveSupport;
      jest
        .spyOn(migrateRoute, 'checkDaemonChatMoveSupport')
        .mockImplementation((scope, options) =>
          realCheck(scope, overDaemon(options)),
        );
      const realMigrate = migrateRoute.adhocMigrateTabsOnDaemon;
      jest
        .spyOn(migrateRoute, 'adhocMigrateTabsOnDaemon')
        .mockImplementation((request, options) =>
          realMigrate(request, overDaemon(options)),
        );
      const realUndo = migrateRoute.undoAdhocMigrateTabsOnDaemon;
      jest
        .spyOn(migrateRoute, 'undoAdhocMigrateTabsOnDaemon')
        .mockImplementation((request, tabIds, options) =>
          realUndo(request, tabIds, overDaemon(options)),
        );
      const realActive = jest.requireActual<typeof sessionsRoute>(
        '../../canopy-runtime/daemon-chat-sessions-route',
      ).readDaemonChatActiveSessions;
      const query = async (
        _operation: string,
        params: unknown,
      ): Promise<unknown> => {
        if (listUnavailable)
          throw new CanopyClientError({
            kind: 'unavailable',
            message: 'The daemon is not answering',
            retry: { kind: 'same_request' },
          });
        return daemon.activeSessions(params);
      };
      jest
        .spyOn(sessionsRoute, 'readDaemonChatActiveSessions')
        .mockImplementation((scope) =>
          realActive(scope, {
            route: () => (sessionsRouteEnabled ? 'daemon' : 'in_process'),
            session: () => Promise.resolve({ query } as never),
          }),
        );
      const answerIdle = async <T>(
        projectId: string,
        ask: () => Promise<T>,
      ): Promise<T> => {
        if (idleUnanswered) throw new Error('The daemon is not answering');
        const answer = await ask();
        const nth = (idleAnswers.get(projectId) ?? 0) + 1;
        idleAnswers.set(projectId, nth);
        await afterIdleAnswer?.(projectId, nth);
        return answer;
      };
      setChatScopeSplitRouteForTests(
        createChatScopeSplitRoute({
          route: () => 'daemon',
          split: (params, attempt) =>
            answerIdle(params.source.projectId, () =>
              daemon.split(params, attempt),
            ),
        }),
      );
      jest
        .spyOn(sessionScope, 'readSessionChatScope')
        .mockImplementation((projectId, worktreeId) =>
          answerIdle(projectId, async () => {
            const { tabsFile, archives, runtimeByChatId, queue } =
              daemonChatSnapshot(
                await daemon.snapshot({ projectId, worktreeId }),
              );
            return {
              tabsFile,
              daemon: {
                runtimeByChatId,
                queue,
                turnByChatId: {},
                staleChatIds: new Set(),
                archivedChatIds: new Set(archives.map(({ chatId }) => chatId)),
              },
            };
          }),
        );
      jest
        .spyOn(terminalDrivenChat, 'liveClaudeTerminalTurnChatIds')
        .mockImplementation(({ projectId, worktreeId }) => {
          if (terminalsUnreadable)
            return Promise.reject(
              new Error('The terminal sessions are not answering'),
            );
          const prefix = `${projectId}/${worktreeId}/`;
          return Promise.resolve(
            [...terminals]
              .filter(
                ([key, state]) =>
                  key.startsWith(prefix) &&
                  terminalDrivenChat.isLiveClaudeTerminalTurnState(state),
              )
              .map(([key]) => key.slice(prefix.length)),
          );
        });
      const realCopy: CopyChats = daemon.repository.copyChats.bind(
        daemon.repository,
      );
      jest
        .spyOn(daemon.repository, 'copyChats')
        .mockImplementation((...args: Parameters<CopyChats>) => {
          const [{ projectId }, destination] = args;
          copiedInto.push({
            projectId: destination.projectId,
            worktreeId: destination.worktreeId,
          });
          duringCopy?.(projectId);
          return refused.has(projectId)
            ? Promise.reject(new Error('These chats cannot be copied'))
            : realCopy(...args).then(async (copied) => {
                await afterCopy?.(projectId);
                return copied;
              });
        });
      jest
        .spyOn(combineGuard, 'assertLegacyCombineAllowed')
        .mockResolvedValue(undefined);
      jest
        .spyOn(combineCore, 'recordLedgerIntentOfWorktreeMove')
        .mockResolvedValue(true);
      jest
        .spyOn(combineCore, 'discardLedgerIntentOfWorktreeMove')
        .mockReturnValue(undefined);
      jest
        .spyOn(combineCore, 'notifyLedgerOfWorktreeMove')
        .mockReturnValue(undefined);
      jest
        .spyOn(browserLifecycle, 'withBrowserTaskOwnerRemoval')
        .mockImplementation((_projectId, _worktreeId, removeOwner) =>
          removeOwner(),
        );
      github.stopPolling();

      create = {
        allowBaseBranchNetwork: false,
        startPostCreateSetup: false,
        seedPanelLayoutMode: false,
        deferGitSetup: false,
      };
      for (const workspaceId of [APP, TOOLS])
        await createSingleRepoWorktree({
          workspaceId,
          branchName: `feature/${workspaceId}`,
          ...create,
        });
      await createMultiRepoWorktree({
        workspaceId: SUITE,
        branchName: 'feature/suite',
        ...create,
      });
      worktrees = {
        [APP]: await created(APP),
        [TOOLS]: await created(TOOLS),
        [SUITE]: await created(SUITE),
      };
    }, TIMEOUT_MS);

    afterEach(async () => {
      await settleDetachedWork();
      resetMainHostedTurnsForTests();
      resetChatStateServiceForTests();
      setChatScopeDeletionForTests();
      setChatScopeSplitRouteForTests();
      jest.restoreAllMocks();
      await runtime.shutdown();
      await daemon.release();
      await closeW5Store?.();
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }, TIMEOUT_MS);

    async function created(projectId: string): Promise<Scope> {
      await settleDetachedWork();
      const [row] = await readWorkspaceWorktrees(projectId);
      const scope = { projectId, worktreeId: row.uuid };
      await writeFile(path.join(checkoutOf(scope), 'notes.txt'), projectId);
      await daemon.repository.transact(
        scope,
        ['first', 'second'].map((name) => ({
          type: 'tab.created' as const,
          tab: chat(`${projectId}-${name}`),
        })),
        { source: 'renderer-command', mutationId: `seed-${projectId}` },
      );
      return scope;
    }

    function checkoutOf({ projectId, worktreeId }: Scope): string {
      const directory = getWorktreeDir(projectId, worktreeId);
      return isMultiRepo(projectId)
        ? path.join(directory, 'repos', 'member')
        : directory;
    }

    async function chatsOf(scope: Scope): Promise<string[]> {
      const { tabsFile } = await daemon.repository.getState(
        scope,
        {},
        { initializeIfMissing: false },
      );
      const { tabsFile: read } = await daemon.repository.getState(
        scope,
        { chatIds: tabsFile.tabs.map(({ id }) => id) },
        { initializeIfMissing: false },
      );
      return read.tabs
        .map(
          ({ title, messages }) =>
            `${title}: ${messages
              .flatMap(({ blocks }) => blocks)
              .map((block) => (block.type === 'text' ? block.text : ''))
              .join(' / ')}`,
        )
        .sort();
    }

    const threadOf = (chatId: string): string => `thread of ${chatId}`;

    async function forkThread({
      sourceThreadId,
    }: CodexThreadForkRequest): Promise<string> {
      const known = await Promise.all(Object.values(worktrees).map(chatsOf));
      const forked = `fork ${codexThreads.size + 1}`;
      codexThreads.set(
        forked,
        known
          .flat()
          .find((line) => sourceThreadId === threadOf(line.split(':')[0])),
      );
      return forked;
    }

    const addCodexChat = (projectId: typeof TOOLS): Promise<unknown> => {
      const id = `${projectId}-codex`;
      return daemon.repository.transact(
        worktrees[projectId],
        [
          {
            type: 'tab.created',
            tab: chat(id, {
              providerType: 'codex',
              sdkSessionId: threadOf(id),
            }),
          },
        ],
        { source: 'renderer-command', mutationId: `seed-${id}` },
      );
    };

    async function expectCodexKnows(
      destination: Scope,
      text: string,
    ): Promise<void> {
      const { tabsFile } = await daemon.repository.getState(destination);
      expect(
        tabsFile.tabs
          .filter(({ providerType }) => providerType === 'codex')
          .map(({ sdkSessionId }) => codexThreads.get(sdkSessionId ?? '')),
      ).toEqual([text]);
      expect(
        (await chatsOf(destination)).filter((line) =>
          line.startsWith(`${text.split(':')[0]}:`),
        ),
      ).toEqual([text]);
    }

    const saidIn = (...projectIds: string[]): string[] =>
      projectIds
        .flatMap((id) => [
          `${id}-first: said in ${id}-first`,
          `${id}-second: said in ${id}-second`,
        ])
        .sort();

    async function rowsOf(projectId: string): Promise<string[]> {
      return (await readWorkspaceWorktrees(projectId)).map(({ uuid }) => uuid);
    }

    async function everything(): Promise<unknown> {
      const { items } = await readAllSidebarItems();
      return {
        projects: items.map((item) => [
          item.id,
          item.type === 'cowork' ? [] : item.worktrees.map(({ uuid }) => uuid),
        ]),
        worktrees: await Promise.all(
          Object.values(worktrees).map(async (scope) => {
            const checkout = checkoutOf(scope);
            return {
              scope,
              isLink: (await lstat(checkout)).isSymbolicLink(),
              notes: await readFile(path.join(checkout, 'notes.txt'), 'utf8'),
              chats: await chatsOf(scope),
            };
          }),
        ),
      };
    }

    type Combined =
      | AdhocMultiRepoCombineResponse
      | AdhocExistingWorktreeCombineResponse;
    const press = (way: Way): Promise<Combined> => {
      const source = worktrees[way === 'absorb' ? SUITE : APP];
      const from = {
        sourceWorkspaceId: source.projectId,
        sourceWorktreeId: source.worktreeId,
      };
      return way === 'add'
        ? combineWorktreeWithWorkspace({
            ...from,
            joinWorkspaceIds: [LIB],
            mode: 'temporary',
          })
        : combineWorktreeWithExistingWorktree({
            ...from,
            joinWorkspaceId: TOOLS,
            joinWorktreeId: worktrees[TOOLS].worktreeId,
            mode: way === 'join' ? 'temporary' : 'update-source-workspace',
          });
    };
    async function askForChats(response: Combined): Promise<void> {
      const destination = {
        destinationWorkspaceId: response.destinationWorkspaceId,
        destinationWorktreeId: response.destinationWorktreeId,
      };
      const sides = [
        ...(response.removedSourceWorktree
          ? [
              {
                workspaceId: response.sourceWorkspaceId,
                worktreeId: response.sourceWorktreeId,
                rewrites: response,
              },
            ]
          : []),
        ...('joinedWorktree' in response
          ? [{ ...response.joinedWorktree, rewrites: response.joinedWorktree }]
          : []),
      ];
      for (const { workspaceId, worktreeId, rewrites } of sides)
        await migrateRoute.adhocMigrateTabsOnDaemon({
          sourceWorkspaceId: workspaceId,
          sourceWorktreeId: worktreeId,
          ...destination,
          filePathRewrites: rewrites.filePathRewrites,
          selectedRepoIdRewrites: rewrites.selectedRepoIdRewrites,
          sourceRootRepoIdRewrite: rewrites.sourceRootRepoIdRewrite,
        });
    }
    async function asWindow(way: Way): Promise<Combined> {
      const response = await press(way);
      await askForChats(response);
      return response;
    }

    const consumedBy = {
      add: [APP],
      join: [APP, TOOLS],
      absorb: [TOOLS],
    } as const satisfies Record<Way, readonly (typeof APP | typeof TOOLS)[]>;

    async function expectCombined(way: Way, response: Combined): Promise<void> {
      const destination = {
        projectId: response.destinationWorkspaceId,
        worktreeId: response.destinationWorktreeId,
      };
      expect(await rowsOf(destination.projectId)).toEqual([
        destination.worktreeId,
      ]);
      for (const projectId of consumedBy[way])
        expect(await rowsOf(projectId)).toEqual([]);
      expect(await chatsOf(destination)).toEqual(
        saidIn(...(way === 'absorb' ? [SUITE] : []), ...consumedBy[way]),
      );
    }

    const startTurn = (projectId: keyof typeof worktrees): void => {
      daemon.running.push({
        ...worktrees[projectId],
        chatId: `${projectId}-first`,
      });
    };
    const UNCHECKED =
      "Couldn't check whether chats are still running in this worktree. Try again.";

    async function expectNoCopies(): Promise<void> {
      for (const destination of copiedInto) {
        const { projectId } = destination;
        if (projectId === SUITE) continue;
        const folder = await readdir(getWorkspaceDir(projectId)).catch(
          (error: unknown) => {
            if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
            throw error;
          },
        );
        if (folder) expect(await chatsOf(destination)).toEqual([]);
      }
    }

    const setTurn = (
      projectId: keyof typeof worktrees,
      running: boolean,
    ): Promise<unknown> => {
      const chatId = `${projectId}-first`;
      return daemon.repository.transact(
        worktrees[projectId],
        [
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              status: running ? 'streaming' : 'completed',
              activeTurn: running
                ? { userMessageId: `${chatId}-m1`, startedAt: 1 }
                : undefined,
              queuedMessageIds: [],
            },
          },
        ],
        {
          source: 'provider',
          mutationId: `turn-${chatId}-${String(running)}`,
        },
      );
    };

    const setQueued = (
      projectId: string,
      waiting: boolean,
      scope: Scope = worktrees[projectId as keyof typeof worktrees],
      kind: 'message' | 'hidden' | 'starting' = 'message',
    ): Promise<unknown> => {
      const chatId = `${projectId}-first`;
      const id = `${chatId}-next`;
      return daemon.repository.transact(
        scope,
        [
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              status: 'idle',
              queuedMessageIds: waiting && kind !== 'starting' ? [id] : [],
              queuedMessages: waiting
                ? [
                    {
                      id,
                      origin: 'desktop',
                      enqueuedAtMs: 1,
                      request: {
                        ...scope,
                        chatId,
                        userMessageId: id,
                        text: 'the next message',
                        ...(kind === 'hidden' && {
                          managedDelegationDeliveryId: id,
                        }),
                      },
                      ...(kind === 'starting' && { dispatching: true }),
                    },
                  ]
                : [],
            },
          },
        ],
        {
          source: 'renderer-command',
          mutationId: `queue-${chatId}-${kind}-${String(waiting)}`,
        },
      );
    };
    const queuedIn = async (
      projectId: keyof typeof worktrees,
    ): Promise<unknown> =>
      (await daemon.repository.getState(worktrees[projectId])).runtimeByChatId[
        `${projectId}-first`
      ]?.queuedMessages?.map(({ request }) => request.text);

    const MESSAGE_QUEUED =
      'A chat in this worktree has a queued message. Send or remove it, then try again.';
    const expectToldWhy = (
      way: Way,
      project: typeof APP | typeof TOOLS,
      refusal: unknown,
      sentence = MESSAGE_QUEUED,
    ): void => {
      const channel =
        way === 'add'
          ? IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace
          : IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree;
      const { shown, sent } = inReleaseBuild(channel, refusal);
      expect(shown).toBe(sentence);
      for (const kept of [
        project,
        worktrees[project].worktreeId,
        'the next message',
        root,
      ])
        expect(sent).not.toContain(kept);
      expect(inReleaseBuild(channel, new Error(sentence)).shown).toBe(
        GENERIC_FAILURE,
      );
    };

    it(
      'a message that waits in the worktree that absorbs another one refuses nothing',
      async () => {
        await setQueued(SUITE, true);
        await expectCombined('absorb', await asWindow('absorb'));
        expect(await queuedIn(SUITE)).toEqual(['the next message']);
      },
      TIMEOUT_MS,
    );

    async function withSharedRepository(clean: Shared): Promise<{
      readonly scopes: Record<Shared, Scope>;
      readonly ignored: string;
      readonly join: (mode: 'temporary' | 'absorb') => Promise<unknown>;
    }> {
      const scopeOf = async (workspaceId: Shared): Promise<Scope> => {
        await createMultiRepoWorktree({
          workspaceId,
          branchName: `feature/${workspaceId}`,
          ...create,
        });
        return created(workspaceId);
      };
      const scopes = {
        [LEFT]: await scopeOf(LEFT),
        [RIGHT]: await scopeOf(RIGHT),
      };
      const checkout = checkoutOf(scopes[clean]);
      const repository = execFileSync(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        { cwd: checkout, encoding: 'utf8' },
      ).trim();
      await mkdir(path.join(repository, 'info'), { recursive: true });
      await writeFile(path.join(repository, 'info', 'exclude'), '.env\n');
      await rm(path.join(checkout, 'notes.txt'));
      const ignored = path.join(checkout, '.env');
      await writeFile(ignored, 'only here');
      return {
        scopes,
        ignored,
        join: (mode) =>
          combineWorktreeWithExistingWorktree({
            sourceWorkspaceId: LEFT,
            sourceWorktreeId: scopes[LEFT].worktreeId,
            joinWorkspaceId: RIGHT,
            joinWorktreeId: scopes[RIGHT].worktreeId,
            mode: mode === 'absorb' ? 'update-source-workspace' : 'temporary',
          }),
      };
    }
    const textOf = (file: string): Promise<string | undefined> =>
      readFile(file, 'utf8').catch(() => undefined);

    async function leftByCombines(...projects: string[]): Promise<string[]> {
      const names = await Promise.all(
        projects.map((projectId) => readdir(getWorkspaceDir(projectId))),
      );
      const records = await readdir(getCombineJournalsDir()).catch(
        (): string[] => [],
      );
      return [
        ...names.flat().filter((name) => name.startsWith('.set-aside-')),
        ...records,
      ];
    }

    const BOTH_SIDES_CLEAN: ['temporary' | 'absorb', Shared][] = [
      ['temporary', LEFT],
      ['temporary', RIGHT],
      ['absorb', LEFT],
      ['absorb', RIGHT],
    ];

    async function expectBothBack(
      scopes: Record<Shared, Scope>,
      clean: Shared,
      ignored: string,
    ): Promise<void> {
      expect(await textOf(ignored)).toBe('only here');
      const changed = clean === LEFT ? RIGHT : LEFT;
      expect(
        await textOf(path.join(checkoutOf(scopes[changed]), 'notes.txt')),
      ).toBe(changed);
      for (const project of [LEFT, RIGHT] as const) {
        const scope = scopes[project];
        expect(await rowsOf(project)).toEqual([scope.worktreeId]);
        const folder = getWorktreeDir(project, scope.worktreeId);
        expect((await lstat(folder)).isDirectory()).toBe(true);
      }
      expect(await leftByCombines(LEFT, RIGHT)).toEqual([]);
    }

    it.each(BOTH_SIDES_CLEAN)(
      'a message that waits only after a join removed a clean checkout brings its ignored files back (%s, clean in %s)',
      async (mode, clean) => {
        const { scopes, ignored, join } = await withSharedRepository(clean);
        let whileJoining: string | undefined = 'not read';
        afterCopy = async (copied): Promise<void> => {
          if (copied !== RIGHT) return;
          afterCopy = undefined;
          whileJoining = await textOf(ignored);
          await setQueued(RIGHT, true, scopes[RIGHT]);
        };
        await expect(join(mode)).rejects.toThrow(MESSAGE_QUEUED);
        await settleDetachedWork();
        expect(whileJoining).toBeUndefined();
        await expectBothBack(scopes, clean, ignored);

        await setQueued(RIGHT, false, scopes[RIGHT]);
        await join(mode);
        expect(await textOf(ignored)).toBeUndefined();
        expect(await leftByCombines(LEFT, RIGHT)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it.each(BOTH_SIDES_CLEAN)(
      'the next start brings back the ignored files of a join the app quit before it was saved (%s, clean in %s)',
      async (mode, clean) => {
        const { scopes, ignored, join } = await withSharedRepository(clean);
        jest
          .mocked(combineCore.recordLedgerIntentOfWorktreeMove)
          .mockRejectedValueOnce(
            new combineChats.CombineUnfinishedError('The app quit'),
          );
        await expect(join(mode)).rejects.toThrow('The app quit');
        await settleDetachedWork();
        expect(await textOf(ignored)).toBeUndefined();
        expect(await leftByCombines(LEFT, RIGHT)).not.toEqual([]);

        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        await expectBothBack(scopes, clean, ignored);
      },
      TIMEOUT_MS,
    );

    it.each(BOTH_SIDES_CLEAN)(
      'a join the app quit after it was saved keeps what it set aside until the next start finishes it (%s, clean in %s)',
      async (mode, clean) => {
        const { scopes, ignored, join } = await withSharedRepository(clean);
        jest
          .spyOn(combineChats, 'moveChatsBeforeRemoval')
          .mockRejectedValueOnce(
            new combineChats.CombineUnfinishedError('The app quit'),
          );
        await expect(join(mode)).rejects.toThrow('The app quit');
        await settleDetachedWork();
        expect(await rowsOf(RIGHT)).toEqual([scopes[RIGHT].worktreeId]);
        expect(await leftByCombines(LEFT, RIGHT)).not.toEqual([]);

        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        expect(await rowsOf(RIGHT)).toEqual([]);
        expect(await textOf(ignored)).toBeUndefined();
        expect(await leftByCombines(LEFT, RIGHT)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it(
      'a Combine that fails once its chats were copied brings back the project root, its CLAUDE.md and its chats together',
      async () => {
        const { worktreeId } = worktrees[SUITE];
        const folder = getWorktreeDir(SUITE, worktreeId);
        const instructions = path.join(folder, 'CLAUDE.md');
        const text = getDefaultWorkspaceClaudeMd(SUITE);
        await writeFile(instructions, text);
        const before = await everything();
        let rootGone = false;
        jest
          .spyOn(compositionRecords, 'removeCompositionWorktree')
          .mockImplementationOnce(async () => {
            rootGone = (await lstat(folder)).isSymbolicLink();
            throw new Error('The list was not written');
          });
        const combine = (): Promise<unknown> =>
          combineWorktreeWithWorkspace({
            sourceWorkspaceId: SUITE,
            sourceWorktreeId: worktreeId,
            joinWorkspaceIds: [LIB],
            mode: 'temporary',
          });
        await expect(combine()).rejects.toThrow('The list was not written');
        await settleDetachedWork();
        expect(rootGone).toBe(true);
        expect(copiedInto).not.toEqual([]);
        expect((await lstat(folder)).isDirectory()).toBe(true);
        expect(await textOf(instructions)).toBe(text);
        expect(await everything()).toEqual(before);
        expect(await chatsOf(worktrees[SUITE])).toEqual(saidIn(SUITE));
        await expectNoCopies();
        expect(await leftByCombines(SUITE)).toEqual([]);

        await combine();
        expect(await rowsOf(SUITE)).toEqual([]);
        expect(await leftByCombines(SUITE)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    const setLaunch = (
      projectId: string,
      state: 'claimed' | 'ended',
      scope: Scope = worktrees[projectId as keyof typeof worktrees],
    ): Promise<unknown> => {
      const chatId = `${projectId}-first`;
      return daemon.repository.transactWith(
        scope,
        (_state, _revision, { turnLaunchAttempts }) => {
          turnLaunchAttempts?.put({
            attemptRef: `launch-${chatId}`,
            admissionGeneration: 1,
            chatId,
            messageId: `${chatId}-m1`,
            eventNamespace: 'initial',
            state,
            claim: {
              launchRequestId: `request-${chatId}`,
              intentDigest: 'digest',
              turnRunId: `run-${chatId}`,
            },
          });
          return [];
        },
        { source: 'provider', mutationId: `launch-${chatId}-${state}` },
      );
    };

    const SOURCE_CHATS = 'Stop active chats before adding a repo';
    const JOINED_CHATS = 'Stop active chats in the selected worktree';

    const sayMore = (
      projectId: typeof APP | typeof TOOLS,
      text: string,
      name: 'first' | 'second' | 'codex' = 'first',
    ): Promise<unknown> => {
      const chatId = `${projectId}-${name}`;
      return daemon.repository.transact(
        worktrees[projectId],
        [
          {
            type: 'message.upserted',
            chatId,
            message: {
              id: `${chatId}-${text}`,
              role: 'user',
              blocks: [{ type: 'text', text }],
              timestamp: 2,
            },
          },
        ],
        { source: 'renderer-command', mutationId: `${chatId}-${text}` },
      );
    };

    const terminalIs = (
      projectId: typeof APP | typeof TOOLS,
      state: ClaudeTerminalTurnState,
    ): void => {
      const { worktreeId } = worktrees[projectId];
      terminals.set(`${projectId}/${worktreeId}/${projectId}-first`, state);
    };

    interface Refusal {
      readonly why: string;
      readonly says: string;
      readonly begin: () => unknown;
      readonly end: () => unknown;
    }

    async function expectEachRefused(
      way: Way,
      project: typeof APP | typeof TOOLS,
      copied: boolean,
      refusals: readonly Refusal[],
    ): Promise<void> {
      const before = await everything();
      for (const { why, says, begin, end } of refusals) {
        copiedInto.length = 0;
        idleMoves.clear();
        await begin();
        const refusal: unknown = await asWindow(way).catch(
          (error: unknown) => error,
        );
        await settleDetachedWork();
        expect({
          why,
          message: String(Reflect.get(Object(refusal), 'message')),
        }).toEqual({ why, message: expect.stringContaining(says) as string });
        if (says === MESSAGE_QUEUED || says === UNCHECKED)
          expectToldWhy(way, project, refusal, says);
        await end();
        expect({ why, copied: copiedInto.length > 0 }).toEqual({ why, copied });
        expect({ why, left: await everything() }).toEqual({
          why,
          left: before,
        });
        await expectNoCopies();
      }
    }

    it.each<[Way, typeof APP | typeof TOOLS, string]>([
      ['add', APP, SOURCE_CHATS],
      ['join', TOOLS, JOINED_CHATS],
    ])(
      'a chat in use, a waiting message and a service that cannot answer each refuse a Combine before anything changes (%s, in %s)',
      async (way, project, stop) => {
        const waits = (
          why: string,
          kind: 'message' | 'hidden' | 'starting',
        ): Refusal => ({
          why,
          says: kind === 'starting' ? stop : MESSAGE_QUEUED,
          begin: (): unknown => setQueued(project, true, undefined, kind),
          end: async (): Promise<void> => {
            if (kind === 'message')
              expect(await queuedIn(project)).toEqual(['the next message']);
            await setQueued(project, false, undefined, kind);
          },
        });
        const older = CoreChatTabsAdhocMigrateParamsSchema.omit({
          checkMoveSupport: true,
          moveId: true,
          undoMoveIds: true,
        });
        const migrate = daemon.migrate;
        let oldService: jest.SpyInstance | undefined;
        let changes: jest.SpyInstance[] = [];
        await expectEachRefused(way, project, false, [
          {
            why: 'core-daemon runs a turn',
            says: stop,
            begin: (): unknown => startTurn(project),
            end: (): void => {
              daemon.running.length = 0;
            },
          },
          {
            why: 'only the desktop app knows of a turn',
            says: stop,
            begin: (): unknown =>
              openMainHostedTurn({
                ...worktrees[project],
                chatId: `${project}-first`,
                userMessageId: 'not-saved-yet',
              }),
            end: resetMainHostedTurnsForTests,
          },
          waits('a message waits', 'message'),
          waits("a delegate's hidden message waits", 'hidden'),
          waits('a message is being started', 'starting'),
          {
            why: 'a turn is being launched',
            says: stop,
            begin: (): unknown => setLaunch(project, 'claimed'),
            end: (): unknown => setLaunch(project, 'ended'),
          },
          {
            why: 'a prompt runs in the terminal',
            says: stop,
            begin: (): unknown => terminalIs(project, 'running'),
            end: (): unknown => terminalIs(project, 'idle'),
          },
          {
            why: 'the terminal sessions cannot be read',
            says: UNCHECKED,
            begin: (): void => {
              terminalsUnreadable = true;
            },
            end: (): void => {
              terminalsUnreadable = false;
            },
          },
          {
            why: 'nobody says which turns run',
            says: UNCHECKED,
            begin: (): void => {
              listUnavailable = true;
            },
            end: (): void => {
              listUnavailable = false;
            },
          },
          {
            why: 'nobody says whether the chats may go',
            says: UNCHECKED,
            begin: (): void => {
              idleUnanswered = true;
            },
            end: (): void => {
              idleUnanswered = false;
            },
          },
          {
            why: 'the service is too old to take copies back',
            says: 'Restart the background service',
            begin: (): void => {
              changes = [
                jest.spyOn(combineCore, 'resolveDestinationWorkspace'),
                jest.spyOn(compositionRecords, 'recordCompositionSource'),
              ];
              oldService = jest
                .spyOn(daemon, 'migrate')
                .mockImplementation(async (params) => {
                  if (!older.safeParse(params).success)
                    throw new CanopyClientError({
                      kind: 'invalid_argument',
                      message: 'Unknown migration field.',
                      retry: { kind: 'never' },
                    });
                  return migrate(params);
                });
            },
            end: (): void => {
              expect(oldService).toHaveBeenCalledTimes(1);
              expect(oldService).toHaveBeenCalledWith(
                expect.objectContaining({
                  checkMoveSupport: true,
                  admitOnly: true,
                }),
              );
              for (const change of changes) {
                expect(change).not.toHaveBeenCalled();
                change.mockRestore();
              }
              oldService?.mockRestore();
            },
          },
        ]);
        await expectCombined(way, await asWindow(way));
      },
      TIMEOUT_MS,
    );

    it.each<Way>(['add', 'join', 'absorb'])(
      'leaves every chat and worktree intact until the daemon can list sessions (%s)',
      async (way) => {
        const before = await everything();
        sessionsRouteEnabled = false;
        await expect(asWindow(way)).rejects.toThrow(UNCHECKED);
        await settleDetachedWork();
        expect(copiedInto).toEqual([]);
        expect(await everything()).toEqual(before);

        sessionsRouteEnabled = true;
        await expectCombined(way, await asWindow(way));
      },
      TIMEOUT_MS,
    );

    const loseCopyReply = (
      meanwhile?: () => Promise<unknown>,
      isSaved = true,
    ): void => {
      const migrate = daemon.migrate;
      const lost: jest.SpyInstance = jest
        .spyOn(daemon, 'migrate')
        .mockImplementation(async (params) => {
          const isCopy =
            params.requireIdleSource &&
            !params.admitOnly &&
            !params.releaseAdmission;
          const moved = await migrate(
            isCopy && !isSaved ? { ...params, releaseAdmission: true } : params,
          );
          if (!isCopy || (isSaved && moved.migratedTabIds.length === 0))
            return moved;
          lost.mockRestore();
          await meanwhile?.();
          throw new CanopyOutcomeUnknownError();
        });
    };

    it.each<[Way, typeof APP | typeof TOOLS, string]>([
      ['add', APP, SOURCE_CHATS],
      ['join', TOOLS, JOINED_CHATS],
      ['absorb', TOOLS, JOINED_CHATS],
    ])(
      'whatever goes wrong once chats are copied takes the Combine back whole, and a lost reply copies no chat twice (%s, in %s)',
      async (way, project, stop) => {
        const onLastMove = (happens: () => void): void => {
          afterIdleMove = (moved, nth): void => {
            if (moved === project && nth === 2) happens();
          };
        };
        const lastMoveSeen = (): void => {
          expect(idleMoves.get(project)).toBe(2);
          afterIdleMove = undefined;
        };
        await expectEachRefused(way, project, true, [
          {
            why: 'a chat cannot be copied',
            says: '',
            begin: (): unknown => refused.add(project),
            end: (): unknown => refused.clear(),
          },
          {
            why: 'a turn starts during the copy',
            says: stop,
            begin: (): void => {
              duringCopy = (copied): void => {
                if (copied === project) startTurn(project);
              };
            },
            end: (): void => {
              duringCopy = undefined;
              daemon.running.length = 0;
            },
          },
          {
            why: 'a message is queued after the copy',
            says: MESSAGE_QUEUED,
            begin: (): void => {
              afterCopy = async (copied): Promise<void> => {
                if (copied !== project) return;
                afterCopy = undefined;
                await setQueued(project, true);
              };
            },
            end: async (): Promise<void> => {
              expect(await queuedIn(project)).toEqual(['the next message']);
              await setQueued(project, false);
            },
          },
          {
            why: 'a prompt is typed into the terminal during the last move',
            says: stop,
            begin: (): unknown =>
              onLastMove(() => terminalIs(project, 'running')),
            end: (): void => {
              lastMoveSeen();
              terminalIs(project, 'idle');
            },
          },
          {
            why: 'the desktop app takes a message after the last check',
            says: stop,
            begin: (): unknown =>
              onLastMove(() => {
                openMainHostedTurn({
                  ...worktrees[project],
                  chatId: `${project}-first`,
                  userMessageId: 'taken-late',
                });
              }),
            end: (): void => {
              lastMoveSeen();
              resetMainHostedTurnsForTests();
            },
          },
          {
            why: 'nobody says which turns run after the copy',
            says: UNCHECKED,
            begin: (): void => {
              duringCopy = (): void => {
                listUnavailable = true;
              };
            },
            end: (): void => {
              duringCopy = undefined;
              listUnavailable = false;
            },
          },
          {
            why: 'the reply of the copy is lost and its repeat is refused',
            says: stop,
            begin: (): unknown =>
              loseCopyReply(() => setLaunch(project, 'claimed')),
            end: (): unknown => setLaunch(project, 'ended'),
          },
          {
            why: 'the old worktree cannot be removed',
            says: 'The list was not written',
            begin: (): unknown =>
              jest
                .spyOn(compositionRecords, 'removeCompositionWorktree')
                .mockRejectedValueOnce(new Error('The list was not written')),
            end: (): unknown => undefined,
          },
        ]);
        loseCopyReply();
        await expectCombined(way, await asWindow(way));
      },
      TIMEOUT_MS,
    );

    it(
      'a Codex chat that went on after a failed Combine arrives with a thread that knows all of it',
      async () => {
        await addCodexChat(TOOLS);
        refused.add(TOOLS);
        await expect(asWindow('absorb')).rejects.toThrow();
        await settleDetachedWork();
        expect(codexThreads.size).toBe(1);

        refused.clear();
        await sayMore(TOOLS, 'and later', 'codex');
        await asWindow('absorb');
        expect(copiedInto.at(-1)).toEqual(copiedInto[0]);
        await expectCodexKnows(
          worktrees[SUITE],
          `${TOOLS}-codex: said in ${TOOLS}-codex / and later`,
        );
      },
      TIMEOUT_MS,
    );

    it.each([
      ['saved', true],
      ['not saved', false],
    ] as const)(
      'a message sent before a copy with a lost reply is asked for again reaches the copied Codex thread (first copy %s)',
      async (_state, isSaved) => {
        await addCodexChat(TOOLS);
        loseCopyReply(() => sayMore(TOOLS, 'and later', 'codex'), isSaved);
        await asWindow('absorb');
        await expectCodexKnows(
          worktrees[SUITE],
          `${TOOLS}-codex: said in ${TOOLS}-codex / and later`,
        );
      },
      TIMEOUT_MS,
    );

    function loseRemovalAnswer(afterwards?: () => Promise<void> | void): void {
      let removing = false;
      let lost = false;
      const remove = compositionRecords.removeCompositionWorktree;
      jest
        .spyOn(compositionRecords, 'removeCompositionWorktree')
        .mockImplementation((request) => {
          removing = true;
          return remove(request);
        });
      const commit = compositionOperation.commitW5BoundaryStep;
      jest
        .spyOn(compositionOperation, 'commitW5BoundaryStep')
        .mockImplementation(async (options, locks, work) => {
          const result = await commit(options, locks, work);
          if (!removing || lost) return result;
          lost = true;
          await afterwards?.();
          throw new Error('The answer was lost');
        });
    }

    async function expectFinished(way: Way): Promise<void> {
      const destination = copiedInto[0];
      expect(await rowsOf(destination.projectId)).toEqual([
        destination.worktreeId,
      ]);
      for (const projectId of consumedBy[way])
        expect(await rowsOf(projectId)).toEqual([]);
      expect(await chatsOf(destination)).toEqual(
        saidIn(...(way === 'absorb' ? [SUITE] : []), ...consumedBy[way]),
      );
    }

    it.each<Way>(['join'])(
      'a removal that worked but answered with an error is not taken back (%s)',
      async (way) => {
        loseRemovalAnswer();
        await expectCombined(way, await asWindow(way));
        expect(combineCore.notifyLedgerOfWorktreeMove).toHaveBeenCalledTimes(
          consumedBy[way].length,
        );
      },
      TIMEOUT_MS,
    );

    it.each<[Way, 'the next start' | 'Combine again']>([
      ['absorb', 'the next start'],
      ['add', 'Combine again'],
    ])(
      'takes nothing back while it cannot read whether the removal worked, and is finished later (%s, by %s)',
      async (way, by) => {
        let unreadable = false;
        const read = workspacePersistence.readWorkspaceWorktreesDetailed;
        jest
          .spyOn(workspacePersistence, 'readWorkspaceWorktreesDetailed')
          .mockImplementation((...args) =>
            unreadable
              ? Promise.reject(new Error('The list cannot be read'))
              : read(...args),
          );
        jest
          .spyOn(compositionRecords, 'removeCompositionWorktree')
          .mockImplementationOnce(() => {
            unreadable = true;
            return Promise.reject(new Error('The list was not written'));
          });
        await expect(asWindow(way)).rejects.toThrow(
          /couldn't confirm that the old worktree was removed/,
        );
        unreadable = false;
        await settleDetachedWork();
        const destination = copiedInto[0];
        expect(await rowsOf(destination.projectId)).toEqual([
          destination.worktreeId,
        ]);
        expect(await chatsOf(destination)).toEqual(
          saidIn(...(way === 'absorb' ? [SUITE] : []), ...consumedBy[way]),
        );

        if (by === 'the next start') await reconcileGitPendingWorktrees();
        else await asWindow(way);
        await settleDetachedWork();
        await expectFinished(way);
      },
      TIMEOUT_MS,
    );

    async function selectCopy(
      destination: Scope,
      sourceId: string,
    ): Promise<void> {
      const { tabsFile } = await daemon.repository.getState(destination);
      const copy = tabsFile.tabs.find(
        (tab) => tab.adhocMigrationSource?.tabId === sourceId,
      );
      if (!copy) throw new Error(`Missing copy of ${sourceId}`);
      await daemon.repository.transact(
        destination,
        [
          {
            type: 'tab.active_changed',
            activeTabId: copy.id,
            lastActiveEditableChatId: copy.id,
          },
        ],
        { source: 'renderer-command', mutationId: `select-${sourceId}` },
      );
    }

    async function expectSelectedCopy(
      destination: Scope,
      sourceId: string,
    ): Promise<void> {
      const { tabsFile } = await daemon.repository.getState(destination);
      expect(
        tabsFile.tabs.find(({ id }) => id === tabsFile.activeTabId)
          ?.adhocMigrationSource?.tabId,
      ).toBe(sourceId);
    }

    it(
      'keeps a join whose removal took one worktree and not the other, and finishes it at the next start',
      async () => {
        const rows = await readWorkspaceWorktrees(TOOLS);
        loseRemovalAnswer(() =>
          compositionRecords.restoreCompositionWorktrees({
            source: 'existing_worktree_join',
            workspaceId: TOOLS,
            rows,
          }),
        );
        await expect(asWindow('join')).rejects.toThrow(
          /one of the old worktrees is still listed/,
        );
        await settleDetachedWork();
        expect(await rowsOf(APP)).toEqual([]);
        expect(await rowsOf(TOOLS)).toHaveLength(1);
        expect(await chatsOf(copiedInto[0])).toEqual(saidIn(APP, TOOLS));

        await selectCopy(copiedInto[0], `${TOOLS}-second`);
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        await expectFinished('join');
        await expectSelectedCopy(copiedInto[0], `${TOOLS}-second`);
      },
      TIMEOUT_MS,
    );

    async function interrupted(way: Way): Promise<Combined> {
      const consumed = await Promise.all(
        consumedBy[way].map(
          async (projectId): Promise<[string, WorktreeData[]]> => [
            projectId,
            await readWorkspaceWorktrees(projectId),
          ],
        ),
      );
      const response = await press(way);
      for (const [workspaceId, rows] of consumed)
        await compositionRecords.restoreCompositionWorktrees({
          source: 'existing_worktree_join',
          workspaceId,
          rows,
        });
      for (const projectId of consumedBy[way])
        expect(await rowsOf(projectId)).toHaveLength(1);
      return response;
    }

    async function writeStreamCard(
      source: Scope,
      chatId: string,
    ): Promise<{
      card: ReturnType<typeof runningBackgroundDelegate>;
      target: Extract<TranscriptTarget, { kind: 'delegation' }>;
    }> {
      const card = runningBackgroundDelegate();
      const [block] = card.blocks;
      if (block.type !== 'delegated_agent_call')
        throw new Error('Missing delegate');
      const target = {
        kind: 'delegation' as const,
        chatId,
        delegationId: block.delegationId,
        runGeneration: block.runGeneration,
      };
      await daemon.repository.transact(
        source,
        [
          {
            type: 'message.upserted',
            chatId,
            message: {
              ...card,
              blocks: [{ ...block, transcriptStore: 'chat-stream-v2' }],
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'running-delegate' },
      );
      return { card, target };
    }

    it(
      'keeps the source listed when a delegate references a missing stream',
      async () => {
        await writeStreamCard(worktrees[APP], `${APP}-first`);
        await expect(press('add')).rejects.toThrow();
        await settleDetachedWork();
        expect(await rowsOf(APP)).toEqual([worktrees[APP].worktreeId]);
        expect(copiedInto).toEqual([]);
      },
      TIMEOUT_MS,
    );

    const FIRST_ITEM = {
      type: 'text' as const,
      id: 'first',
      text: 'first',
      sequence: 0,
      occurredAt: 3,
    };
    const LAST_ITEM = {
      ...FIRST_ITEM,
      id: 'last',
      text: 'last',
      sequence: 1,
      occurredAt: 4,
    };

    async function seedLegacyRun(
      source: Scope,
      status: 'running' | 'cancelled',
    ): Promise<{
      chatId: string;
      run: DelegationRun;
      loseLog: () => Promise<void>;
    }> {
      const { repository } = daemon;
      const chatId = `${source.projectId}-first`;
      const card = runningBackgroundDelegate();
      const [block] = card.blocks;
      if (block.type !== 'delegated_agent_call')
        throw new Error('Missing delegate');
      const run = {
        delegationId: block.delegationId,
        runGeneration: block.runGeneration,
      };
      await repository.transact(
        source,
        [
          {
            type: 'message.upserted',
            chatId,
            message: {
              ...card,
              blocks: [{ ...block, status, transcriptStore: 'chat-log-v1' }],
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'legacy-card' },
      );
      expect(
        await repository.appendDelegationItems(source, chatId, [
          { run, items: [FIRST_ITEM] },
        ]),
      ).toBe(true);
      const logs = new ChatDelegationLogs(
        path.join(daemon.directoryOf(source), 'transcripts'),
      );
      const loseLog = (): Promise<void> => rm(logs.path(chatId, run));
      return { chatId, run, loseLog };
    }

    const moveApp = (
      options: Pick<
        CoreChatTabsAdhocMigrateParams,
        'requireIdleSource' | 'undoTabIds'
      >,
    ): Promise<CoreChatTabsAdhocMigrateResult> =>
      daemon.migrate({
        source: { workspaceId: APP, worktreeId: worktrees[APP].worktreeId },
        destination: {
          workspaceId: SUITE,
          worktreeId: worktrees[SUITE].worktreeId,
        },
        filePathRewrites: [],
        selectedRepoIdRewrites: [],
        ...options,
      });
    const idleMove = (): Promise<CoreChatTabsAdhocMigrateResult> =>
      moveApp({ requireIdleSource: true });

    async function copyLegacyRun(status: 'running' | 'cancelled'): Promise<{
      chatId: string;
      run: DelegationRun;
      oldId: string;
      loseLog: () => Promise<void>;
      copies: () => Promise<string[]>;
      evict: () => Promise<void>;
      readCopy: (id: string) => Promise<AgentDelegationTranscriptItem[]>;
    }> {
      const { repository } = daemon;
      const destination = worktrees[SUITE];
      const seeded = await seedLegacyRun(worktrees[APP], status);
      const { chatId, run } = seeded;
      const copies = async (): Promise<string[]> =>
        (await repository.getState(destination)).tabsFile.tabs
          .filter((tab) => tab.adhocMigrationSource?.tabId === chatId)
          .map((tab) => tab.id);
      const evict = async (): Promise<void> => {
        expect(await repository.evictScope(worktrees[APP])).toBe(true);
        expect(await repository.evictScope(destination)).toBe(true);
      };
      const readCopy = (id: string): Promise<AgentDelegationTranscriptItem[]> =>
        repository.readDelegationItems(destination, id, run);
      expect((await idleMove()).migratedTabIds).toHaveLength(2);
      const original = await copies();
      expect(original).toHaveLength(1);
      const [oldId] = original;
      expect(await readCopy(oldId)).toEqual([FIRST_ITEM]);
      return { ...seeded, oldId, copies, evict, readCopy };
    }

    const enablePlanMode = (chatId: string): Promise<unknown> =>
      daemon.repository.transact(
        worktrees[APP],
        [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { planMode: true },
          },
        ],
        { source: 'renderer-command', mutationId: 'enable-plan' },
      );

    it(
      'refuses to replace a copied run when its source log disappears',
      async () => {
        const { oldId, loseLog, copies, evict, readCopy } =
          await copyLegacyRun('cancelled');
        await evict();
        await loseLog();
        await expect(idleMove()).rejects.toThrow();
        expect(await copies()).toEqual([oldId]);
        expect(await readCopy(oldId)).toEqual([FIRST_ITEM]);
      },
      TIMEOUT_MS,
    );

    it(
      'checks the source log again before removing a superseded copy',
      async () => {
        const { chatId, oldId, loseLog, copies, evict, readCopy } =
          await copyLegacyRun('cancelled');
        await enablePlanMode(chatId);
        afterCopy = async (): Promise<void> => {
          afterCopy = undefined;
          await loseLog();
        };
        await expect(idleMove()).rejects.toThrow();
        await evict();
        expect(await copies()).toHaveLength(2);
        expect(await copies()).toContain(oldId);
        expect(await readCopy(oldId)).toEqual([FIRST_ITEM]);
      },
      TIMEOUT_MS,
    );

    it.each<Way>(['join'])(
      'keeps the only delegate items through rollback after the last move refuses (%s)',
      async (way) => {
        const { repository } = daemon;
        const [projectId] = consumedBy[way];
        const { chatId, run, loseLog } = await seedLegacyRun(
          worktrees[projectId],
          'cancelled',
        );
        let copiedId: string | undefined;
        afterCopy = async (copied): Promise<void> => {
          if (copied !== projectId) return;
          afterCopy = undefined;
          const { tabsFile } = await repository.getState(copiedInto[0]);
          copiedId = tabsFile.tabs.find(
            (tab) => tab.adhocMigrationSource?.tabId === chatId,
          )?.id;
          await loseLog();
        };
        await expect(press(way)).rejects.toThrow();
        await settleDetachedWork();
        if (!copiedId) throw new Error('Missing first pass');
        for (const id of consumedBy[way])
          expect(await rowsOf(id)).toEqual([worktrees[id].worktreeId]);
        const [destination] = copiedInto;
        expect(await rowsOf(destination.projectId)).toEqual([
          destination.worktreeId,
        ]);
        expect(await repository.evictScope(destination)).toBe(true);
        const { tabsFile } = await repository.getState(destination);
        expect(
          tabsFile.tabs
            .filter((tab) => tab.adhocMigrationSource)
            .map((tab) => tab.id),
        ).toEqual([copiedId]);
        expect(
          await repository.readDelegationItems(destination, copiedId, run),
        ).toEqual([FIRST_ITEM]);
      },
      TIMEOUT_MS,
    );

    it.each(['source', 'destination'] as const)(
      'an idle move keeps legacy delegate items appended only at the %s',
      async (appendTo) => {
        const { repository } = daemon;
        const { chatId, run, oldId, copies, evict, readCopy } =
          await copyLegacyRun('running');
        const atSource = appendTo === 'source';
        const scope = worktrees[atSource ? APP : SUITE];
        const before = (await repository.getState(scope)).tabsFile;
        expect(
          await repository.appendDelegationItems(
            scope,
            atSource ? chatId : oldId,
            [{ run, items: [LAST_ITEM] }],
          ),
        ).toBe(true);
        expect((await repository.getState(scope)).tabsFile).toEqual(before);
        if (!atSource) await enablePlanMode(chatId);
        await evict();
        const refreshed = (await idleMove()).migratedTabIds;
        expect(refreshed).toHaveLength(1);
        await evict();
        expect((await idleMove()).migratedTabIds).toEqual([]);
        expect(await copies()).toEqual(
          atSource ? refreshed : [oldId, ...refreshed],
        );
        expect(await readCopy(refreshed[0])).toEqual(
          atSource ? [FIRST_ITEM, LAST_ITEM] : [FIRST_ITEM],
        );
        if (!atSource)
          expect(await readCopy(oldId)).toEqual([FIRST_ITEM, LAST_ITEM]);
      },
      TIMEOUT_MS,
    );

    async function openChildStream(
      source: Scope,
      chatId: string,
    ): Promise<{
      target: Extract<TranscriptTarget, { kind: 'delegation' }>;
      row: (n: number) => DelegationChildRow;
    }> {
      const { repository } = daemon;
      expect(await repository.evictScope(source)).toBe(true);
      await daemon.asPromotingBuild(async (promoting) => {
        await promoting.getState(source);
      });
      const { card, target } = await writeStreamCard(source, chatId);
      const row = (n: number): DelegationChildRow => ({
        id: `${card.id}:child-${n}`,
        role: 'assistant',
        timestamp: 3 + n,
        blocks: [{ type: 'text', text: `step ${n}` }],
        parentBlockId: card.id,
        delegationSequence: n - 1,
        itemRevision: 0,
        final: true,
      });
      await repository.registerGeneration(source, {
        chatId,
        delegationId: target.delegationId,
        runGeneration: target.runGeneration,
        createdAt: 2,
        store: 'stream',
        origin: { kind: 'launch', anchorMessageId: card.id },
        executionMode: 'background',
      });
      await repository.openChildStream(source, target);
      await repository.commitChildStream(source, target, 'first-step', [
        row(1),
      ]);
      return { target, row };
    }

    it.each([
      ['removes a copy while the source still has', false],
      ['keeps a copy once the source lost', true],
    ] as const)(
      'an undone move %s its child stream',
      async (_what, isLost) => {
        const source = worktrees[APP];
        const chatId = `${APP}-first`;
        await openChildStream(source, chatId);
        expect((await idleMove()).migratedTabIds).toHaveLength(2);
        const streams = path.join(
          daemon.directoryOf(source),
          'transcripts',
          'delegations',
          chatId,
          'v2',
        );
        if (isLost) await rename(streams, `${streams}-lost`);
        try {
          const { migratedTabIds: kept } = await moveApp({ undoTabIds: [] });
          const { tabsFile } = await daemon.repository.getState(
            worktrees[SUITE],
          );
          const copies = tabsFile.tabs.filter(
            (tab) => tab.adhocMigrationSource,
          );
          expect(copies.map((tab) => tab.adhocMigrationSource?.tabId)).toEqual(
            isLost ? [chatId] : [],
          );
          expect(kept).toEqual(copies.map(({ id }) => id));
        } finally {
          if (isLost) await rename(`${streams}-lost`, streams);
        }
      },
      TIMEOUT_MS,
    );

    async function expectChildRefresh(
      move: () => Promise<{ migratedTabIds: readonly string[] }>,
    ): Promise<void> {
      const { repository } = daemon;
      const source = worktrees[APP];
      const destination = worktrees[SUITE];
      const chatId = `${APP}-first`;
      const { target, row } = await openChildStream(source, chatId);
      const parent = async (): Promise<ReturnType<typeof chat>['transcript']> =>
        (await repository.getState(source)).tabsFile.tabs.find(
          (tab) => tab.id === chatId,
        )?.transcript;
      const before = await parent();
      expect(before).toBeDefined();
      expect((await move()).migratedTabIds).toHaveLength(2);
      expect((await move()).migratedTabIds).toEqual([]);

      await repository.commitChildStream(source, target, 'last-step', [row(2)]);
      await repository.settleDelegationResult(source, {
        target,
        settlementKey: 'completed-delegate',
        resultIndex: 1,
        outcome: { status: 'completed', startedAt: 2, finishedAt: 9 },
        finalChanges: [],
        answer: { role: 'final', text: 'All done' },
      });
      expect(await parent()).toEqual(before);
      const refreshed = (await move()).migratedTabIds;
      expect(refreshed).toHaveLength(1);
      expect(await repository.evictScope(source)).toBe(true);
      expect(await repository.evictScope(destination)).toBe(true);
      expect((await move()).migratedTabIds).toEqual([]);
      const { tabsFile } = await repository.getState(destination);
      expect(
        tabsFile.tabs
          .filter((tab) => tab.adhocMigrationSource?.tabId === chatId)
          .map((tab) => tab.id),
      ).toEqual(refreshed);
      const copied = { ...target, chatId: refreshed[0] };
      const descriptor = await repository.getChildStreamState(
        destination,
        copied,
      );
      if (!descriptor) throw new Error('Missing child transcript');
      expect(descriptor.status).toBe('settled');
      expect(
        await repository.getChildStreamMessage(
          destination,
          copied,
          row(2).id,
          descriptor.streamRevision,
        ),
      ).toMatchObject(row(2));
    }

    it(
      'an idle move refreshes a settled child once when its parent is unchanged',
      () => expectChildRefresh(idleMove),
      TIMEOUT_MS,
    );

    const failOnceUsed = (
      use: (destination: Scope) => Promise<unknown>,
    ): void => {
      jest
        .spyOn(compositionRecords, 'removeCompositionWorktree')
        .mockImplementationOnce(async () => {
          await use(copiedInto[0]);
          throw new Error('The list was not written');
        });
    };

    const startOneThere = (destination: Scope): Promise<unknown> =>
      daemon.repository.transact(
        destination,
        [{ type: 'tab.created', tab: chat('started-there') }],
        { source: 'renderer-command', mutationId: 'started-there' },
      );
    const archiveOneThere = (destination: Scope): Promise<unknown> =>
      daemon.repository.transact(
        destination,
        [
          {
            type: 'archive.upserted',
            entry: {
              tab: chat('archived-there'),
              archivedAt: new Date().toISOString(),
              turnCount: 1,
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'archived-there' },
      );
    const copyIn = async (destination: Scope): Promise<string> => {
      const { tabsFile } = await daemon.repository.getState(destination);
      const copy = tabsFile.tabs.find(({ title }) => title === `${APP}-first`);
      if (!copy) throw new Error('Expected the copied chat');
      return copy.id;
    };
    const writeInTheCopy = async (
      destination: Scope,
      id: string,
      text: string,
    ): Promise<unknown> =>
      daemon.repository.transact(
        destination,
        [
          {
            type: 'message.upserted',
            chatId: await copyIn(destination),
            message: {
              id,
              role: 'user',
              blocks: [{ type: 'text', text }],
              timestamp: 3,
            },
          },
        ],
        { source: 'renderer-command', mutationId: 'write-in-the-copy' },
      );
    const sayInTheCopy = (destination: Scope): Promise<unknown> =>
      writeInTheCopy(destination, 'typed-in-the-copy', 'typed in the copy');
    const editTheCopy = (destination: Scope): Promise<unknown> =>
      writeInTheCopy(destination, `${APP}-first-m1`, 'edited in the copy');
    const sendWithoutATurn = async (destination: Scope): Promise<unknown> => {
      const chatId = await copyIn(destination);
      return daemon.repository.transactWith(
        destination,
        (_state, _revision, { turnLaunchAttempts }) => {
          turnLaunchAttempts?.put({
            attemptRef: 'waits-to-start',
            admissionGeneration: 1,
            chatId,
            messageId: 'not-in-the-chat-yet',
            eventNamespace: 'initial',
            state: 'admitted',
            stagedTextDigest: 'a'.repeat(64),
          });
          return [];
        },
        { source: 'renderer-command', mutationId: 'waits-to-start' },
      );
    };
    const openTurnDuringTheLastLook = (
      destination: Scope,
    ): Promise<unknown> => {
      afterIdleAnswer = (projectId): Promise<void> => {
        if (projectId === destination.projectId)
          openMainHostedTurn({
            ...destination,
            chatId: 'just-opened',
            userMessageId: 'not-saved-yet',
          });
        return Promise.resolve();
      };
      return Promise.resolve();
    };

    it.each<[string, Way, (destination: Scope) => Promise<unknown>]>([
      ['a message in a copied chat', 'add', sayInTheCopy],
      ['an edit of the last message in a copied chat', 'add', editTheCopy],
      [
        'a message in a copied chat whose turn has not opened',
        'add',
        sendWithoutATurn,
      ],
      ['a chat of its own', 'join', startOneThere],
      ['an archived chat', 'add', archiveOneThere],
      [
        'a turn only the desktop app knows of',
        'add',
        openTurnDuringTheLastLook,
      ],
    ])(
      'a failed Combine keeps a combined worktree that got %s, and finishes at the next start (%s)',
      async (_what, way, use) => {
        failOnceUsed(use);
        await expect(asWindow(way)).rejects.toThrow(/already has new messages/);
        await settleDetachedWork();
        const [destination] = copiedInto;
        expect(await rowsOf(destination.projectId)).toEqual([
          destination.worktreeId,
        ]);
        afterIdleAnswer = undefined;
        resetMainHostedTurnsForTests();

        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        for (const consumed of consumedBy[way])
          expect(await rowsOf(consumed)).toEqual([]);
        expect(await chatsOf(destination)).toEqual(
          [
            ...saidIn(...consumedBy[way]).map((line) => {
              if (!line.startsWith(`${APP}-first:`)) return line;
              if (use === sayInTheCopy) return `${line} / typed in the copy`;
              return use === editTheCopy
                ? `${APP}-first: edited in the copy`
                : line;
            }),
            ...(use === startOneThere
              ? ['started-there: said in started-there']
              : []),
          ].sort(),
        );
        const { archivesFile } = await daemon.repository.getState(destination);
        expect(archivesFile.archived.map(({ tab }) => tab.id)).toEqual(
          use === archiveOneThere ? ['archived-there'] : [],
        );
      },
      TIMEOUT_MS,
    );

    it.each<[Way, Parameters<typeof refuseWipes>[1]]>([
      ['add', 'at the start'],
      ['add', 'partway'],
      ['join', 'at the start'],
      ['join', 'partway'],
    ])(
      'CAN-11310: a failed Combine keeps the new worktree when the deletion of its chats stops, and deleting it lets the Combine run again without touching its archive (%s, stopped %s)',
      async (way, stop) => {
        const sources = async (): Promise<unknown> =>
          Reflect.get(Object(await everything()), 'worktrees');
        const projects = async (): Promise<string[]> =>
          (await readAllSidebarItems()).items.map(({ id }) => id);
        const before = { sources: await sources(), projects: await projects() };

        const failAndDelete = async (): Promise<Scope> => {
          copiedInto.length = 0;
          const allow = refuseWipes(daemon, stop, () => copiedInto.slice(0, 1));
          failOnceUsed(() => Promise.resolve());
          await expect(press(way)).rejects.toThrow('The list was not written');
          await settleDetachedWork();
          const [kept] = copiedInto;
          const stored = daemon.directoryOf(kept);
          const expectKept = async (): Promise<void> => {
            expect(await rowsOf(kept.projectId)).toEqual([kept.worktreeId]);
            expect(await isStored(stored)).toBe(true);
            expect(
              (await pendingWorktreeDataPurges()).filter(
                ({ worktreeId }) => worktreeId === kept.worktreeId,
              ),
            ).toEqual([]);
            expect(await sources()).toEqual(before.sources);
            expect(await projects()).toEqual([
              ...before.projects,
              kept.projectId,
            ]);
          };
          await expectKept();
          await reconcileGitPendingWorktrees();
          await settleDetachedWork();
          await expectKept();

          allow();
          if (stop === 'at the start') await startOneThere(kept);
          const [row] = await readWorkspaceWorktrees(kept.projectId);
          await deleteInTheApp({
            workspaceId: kept.projectId,
            worktreeId: kept.worktreeId,
            expectedCreatedAt: row.createdAt,
            expectedBranchName: row.branchName,
            deleteBranch: true,
            typedRefusal: true,
            deleteWithoutRetentionIfMissing: true,
          });
          await settleDetachedWork();
          expect(await rowsOf(kept.projectId)).toEqual([]);
          expect(await isStored(stored)).toBe(false);
          expect(await sources()).toEqual(before.sources);
          return kept;
        };

        const first = await failAndDelete();
        const archive = async (): Promise<unknown> => ({
          manifest: await readFile(
            getArchivedContainerManifestPath(first.projectId, first.worktreeId),
            'utf8',
          ),
          said: await saidOnDisk(
            getArchivedContainerDir(first.projectId, first.worktreeId),
          ),
        });
        const archived = await archive();
        if (stop === 'at the start')
          expect(archived).toMatchObject({
            said: expect.arrayContaining(['started-there']) as unknown,
          });

        const removed = jest
          .spyOn(workspacePersistence, 'isWorkspaceWorktreeRecentlyRemoved')
          .mockReturnValue(false);
        const second = await failAndDelete();
        removed.mockRestore();
        expect(second.projectId).toBe(first.projectId);
        expect(second.worktreeId).not.toBe(first.worktreeId);
        expect(await archive()).toEqual(archived);

        copiedInto.length = 0;
        await expectCombined(way, await asWindow(way));
        expect(await archive()).toEqual(archived);
      },
      TIMEOUT_MS,
    );

    async function deleteInTheApp(request: object): Promise<void> {
      const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
      const register = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, handler) => {
          handlers.set(channel, handler);
        });
      registerWorkspaceHandlers(() => null, {
        dispatcher: runtime,
        resolveCaller: (): CanopyCallerDescriptor => WINDOW,
      });
      register.mockRestore();
      const handler = handlers.get(IPC_CHANNELS.workspaceArchiveWorktree);
      if (!handler) throw new Error('The delete channel is not registered');
      const event = {
        sender: { isDestroyed: (): boolean => false, send: (): void => {} },
      } as unknown as Parameters<typeof handler>[0];
      expect(await handler(event, request)).toMatchObject({ success: true });
    }

    const refuseCopyThenGoSilent = (
      meanwhile: (destination: Scope) => Promise<unknown>,
    ): void => {
      jest
        .spyOn(daemon.repository, 'copyChats')
        .mockImplementation(async (_source, { projectId, worktreeId }) => {
          copiedInto.push({ projectId, worktreeId });
          await meanwhile({ projectId, worktreeId });
          idleUnanswered = true;
          throw new Error('These chats cannot be copied');
        });
    };
    const CHATS_UNCHECKED =
      /couldn't check the chats in the combined worktree, so nothing was taken back/;

    it(
      'a Combine that copied nothing and cannot ask about chats keeps the new project with a chat on disk',
      async () => {
        refuseCopyThenGoSilent(startOneThere);
        await expect(asWindow('add')).rejects.toThrow(CHATS_UNCHECKED);
        await settleDetachedWork();
        const [destination] = copiedInto;
        expect(await rowsOf(destination.projectId)).toEqual([
          destination.worktreeId,
        ]);
        expect(await chatsOf(destination)).toEqual([
          'started-there: said in started-there',
        ]);
        expect(await rowsOf(APP)).toEqual([worktrees[APP].worktreeId]);
      },
      TIMEOUT_MS,
    );

    it(
      'a Combine that copied nothing keeps the new project when its chats cannot be read on disk either',
      async () => {
        refuseCopyThenGoSilent(() => Promise.resolve());
        jest
          .spyOn(splitItems, 'hasUsedSplitDestinationChats')
          .mockRejectedValueOnce(new Error('These chats cannot be read'));
        await expect(asWindow('add')).rejects.toThrow(CHATS_UNCHECKED);
        await settleDetachedWork();
        expect(await rowsOf(copiedInto[0].projectId)).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    describe('a Split that the background service leaves open', () => {
      let uninstallLockKeys: () => void;
      beforeEach(() => {
        uninstallLockKeys = installSplitLockKeyResolver();
      });
      afterEach(() => {
        uninstallLockKeys();
      });

      function closeChatsBeforeRemoval(): void {
        const remove = splitRecords.removeSplitCreatedWorkspace;
        jest
          .spyOn(splitRecords, 'removeSplitCreatedWorkspace')
          .mockImplementation((request) =>
            remove({
              ...request,
              containsRollbackData: async (): Promise<boolean> => {
                if (await request.containsRollbackData()) return true;
                for (const worktreeId of request.worktreeIds)
                  await daemon.repository.evictScope({
                    projectId: request.workspaceId,
                    worktreeId,
                  });
                return false;
              },
            }),
          );
      }

      const member = (): string => path.join(root, 'repos', 'member');
      const split = (
        hooks?: Parameters<typeof splitTemporaryWorkspaceWorktree>[1],
      ): Promise<unknown> =>
        splitTemporaryWorkspaceWorktree(
          {
            workspaceId: SUITE,
            worktreeId: worktrees[SUITE].worktreeId,
            selections: { member: 'split' },
            rootAction: 'archive',
          },
          hooks,
        );
      const projects = async (): Promise<string[]> =>
        (await readAllSidebarItems()).items.map(({ id }) => id);

      async function prepareSplit(answersFirst = false): Promise<() => void> {
        closeChatsBeforeRemoval();
        await writeJson(getWorkspaceConfigPath(SUITE), {
          version: 1,
          type: 'multi-repo',
          temporary: true,
          repos: [{ id: 'member', name: 'member', repoPath: member() }],
        });
        await refreshWorkspaceRegistries();
        await daemon.repository.transact(
          worktrees[SUITE],
          [
            {
              type: 'tab.created',
              tab: chat('in-member', { selectedRepoId: 'member' }),
            },
          ],
          { source: 'renderer-command', mutationId: 'seed-in-member' },
        );
        let answers = answersFirst;
        setChatScopeSplitRouteForTests(
          createChatScopeSplitRoute({
            route: () => 'daemon',
            workspaceType: () => 'single-repo',
            registryComplete: () => true,
            flush: async ({ scope }, attempt) => {
              attempt.markReached();
              attempt.markDispatched();
              await daemon.repository.flushScope(scope);
              return { flushed: true as const };
            },
            split: (params, attempt) => {
              if (answers) return daemon.split(params, attempt);
              attempt.markReached();
              attempt.markDispatched();
              return Promise.reject(new CanopyOutcomeUnknownError());
            },
            splitUndo: daemon.splitUndo,
          }),
        );
        return () => {
          answers = true;
        };
      }

      async function openSplit(): Promise<string> {
        const answer = await prepareSplit();
        const before = await projects();
        await expect(split()).rejects.toThrow(/retained for recovery/i);
        await settleDetachedWork();
        const [opened, ...others] = (await projects()).filter(
          (id) => !before.includes(id),
        );
        expect(others).toEqual([]);
        expect(await rowsOf(opened)).toHaveLength(1);
        expect(
          await splitItems.listPendingDaemonSplitWorktreeIds(SUITE),
        ).toEqual([worktrees[SUITE].worktreeId]);
        await refreshWorkspaceRegistries();
        answer();
        return opened;
      }

      async function archiveOwnWork(projectId: string): Promise<Scope> {
        const { id } = await createSingleRepoWorktree({
          workspaceId: projectId,
          branchName: 'feature/own',
          ...create,
        });
        await settleDetachedWork();
        const own = { projectId, worktreeId: id };
        await writeFile(
          path.join(getWorktreeDir(projectId, id), 'notes.txt'),
          'not committed',
        );
        await daemon.repository.transact(
          own,
          [{ type: 'tab.created', tab: chat('own-chat') }],
          { source: 'renderer-command', mutationId: 'seed-own-chat' },
        );
        await archiveSingleRepoWorktree({
          workspaceId: projectId,
          worktreeId: id,
          deleteBranch: false,
        });
        await settleDetachedWork();
        expect(await rowsOf(projectId)).not.toContain(id);
        return own;
      }

      async function archiveOf({
        projectId,
        worktreeId,
      }: Scope): Promise<unknown> {
        const folder = getArchivedContainerDir(projectId, worktreeId);
        const { diskUsage: _measured, ...record } =
          await readArchivedContainerManifest(projectId, worktreeId);
        void _measured;
        const files = (
          await readdir(folder, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile() && entry.name !== 'container.json')
          .map((entry) => path.join(entry.parentPath, entry.name))
          .sort();
        return {
          record,
          files: await Promise.all(
            files.map(async (file) => [
              path.relative(folder, file),
              (await readFile(file)).toString('base64'),
            ]),
          ),
          references: execFileSync(
            'git',
            [
              '-C',
              member(),
              'for-each-ref',
              '--format=%(refname) %(objectname)',
            ],
            { encoding: 'utf8' },
          ),
        };
      }

      async function expectSplitTakenBack(): Promise<void> {
        await settleDetachedWork();
        expect(
          await splitItems.listPendingDaemonSplitWorktreeIds(SUITE),
        ).toEqual([]);
        expect(await chatsOf(worktrees[SUITE])).toEqual(
          [...saidIn(SUITE), 'in-member: said in in-member'].sort(),
        );
      }

      const recoveries: readonly [string, () => Promise<unknown>][] = [
        [
          'the next start',
          (): Promise<unknown> => reconcileGitPendingWorktrees(),
        ],
        [
          'the next Split',
          (): Promise<unknown> =>
            expect(
              split({
                consumeDestructiveApproval: () =>
                  Promise.reject(new Error('Not now')),
              }),
            ).rejects.toThrow('Not now'),
        ],
      ];

      it.each(recoveries)(
        'keeps the new project with an archive in it at %s',
        async (_, recover) => {
          const projectId = await openSplit();
          const own = await archiveOwnWork(projectId);
          const before = await archiveOf(own);

          await recover();
          await expectSplitTakenBack();
          expect(await projects()).toContain(projectId);
          expect(await archiveOf(own)).toEqual(before);

          await restoreArchivedContainer(own.projectId, own.worktreeId);
          await settleDetachedWork();
          const [worktreeId, ...others] = await rowsOf(projectId);
          expect(others).toEqual([]);
          expect(
            await readFile(
              path.join(getWorktreeDir(projectId, worktreeId), 'notes.txt'),
              'utf8',
            ),
          ).toBe('not committed');
          expect(await chatsOf({ projectId, worktreeId })).toEqual([
            'own-chat: said in own-chat',
          ]);
        },
        TIMEOUT_MS,
      );

      it(
        'keeps the new project while its archives cannot be read, and the next start looks again',
        async () => {
          const projectId = await openSplit();
          const archives = getArchivedContainersRootDir(projectId);
          await rm(archives, { recursive: true, force: true });
          await writeFile(archives, 'not a folder');

          await reconcileGitPendingWorktrees();
          await settleDetachedWork();
          expect(await projects()).toContain(projectId);
          expect(await readFile(archives, 'utf8')).toBe('not a folder');
          expect(
            await splitItems.listPendingDaemonSplitWorktreeIds(SUITE),
          ).toEqual([worktrees[SUITE].worktreeId]);

          await rm(archives);
          await reconcileGitPendingWorktrees();
          await expectSplitTakenBack();
          expect(await projects()).not.toContain(projectId);
        },
        TIMEOUT_MS,
      );

      it.each(['an archive', 'a checkout', 'nothing'])(
        'keeps the new project of a Split that fails partway unless nothing is in it (%s)',
        async (held) => {
          await prepareSplit(true);
          const before = await projects();
          const opened = async (): Promise<string[]> =>
            (await projects()).filter((id) => !before.includes(id));
          const move = git.moveWorktree;
          let movedTo = '';
          const moving = jest
            .spyOn(git, 'moveWorktree')
            .mockImplementation(async (repoPath, from, to) => {
              const [projectId] = await opened();
              const archives = getArchivedContainersRootDir(projectId);
              if (held === 'an archive')
                await writeJson(path.join(archives, 'own', 'kept.json'), {});
              if (held === 'a checkout' && !movedTo) {
                await move(repoPath, from, to);
                movedTo = to;
              }
              throw new Error('The checkout cannot be moved');
            });
          const ends: unknown[] = [];

          await split({
            onComplete: ({ success, error, warnings }) => {
              ends.push({
                success,
                error,
                toldWhyKept: warnings.some((text) =>
                  text.includes('were retained because'),
                ),
              });
            },
          });
          await expectSplitTakenBack();
          moving.mockRestore();
          expect(ends).toEqual([
            {
              success: false,
              error: 'The checkout cannot be moved',
              toldWhyKept: held !== 'nothing',
            },
          ]);
          const left = await opened();
          expect(left).toHaveLength(held === 'nothing' ? 0 : 1);
          if (held === 'an archive')
            expect(
              await readdir(getArchivedContainersRootDir(left[0])),
            ).toEqual(['own']);
          if (held === 'a checkout') {
            expect(
              await readFile(path.join(movedTo, 'notes.txt'), 'utf8'),
            ).toBe(SUITE);
            expect(await rowsOf(left[0])).toHaveLength(1);
          }
        },
        TIMEOUT_MS,
      );

      it.each(recoveries)(
        'takes the new project back when nothing is in it at %s',
        async (_, recover) => {
          const projectId = await openSplit();

          await recover();
          await expectSplitTakenBack();
          expect(await projects()).not.toContain(projectId);
        },
        TIMEOUT_MS,
      );

      it.each([
        ['worktrees', true],
        ['worktrees', false],
        ['worktrees.noindex', true],
        ['worktrees.noindex', false],
      ])(
        'keeps a checkout that had moved to %s, with its uncommitted files, at the next start (the other folder can be read: %s)',
        async (folder, readable) => {
          const projectId = await openSplit();
          const [worktreeId] = await rowsOf(projectId);
          const project = getWorkspaceDir(projectId);
          const name = path.basename(getWorktreeDir(projectId, worktreeId));
          const from = checkoutOf(worktrees[SUITE]);
          const to = path.join(project, folder, name);
          await writeFile(path.join(from, 'README.md'), 'not committed');
          await mkdir(path.dirname(to), { recursive: true });
          await git.moveWorktree(member(), from, to);
          if (!readable) {
            const [other] = ['worktrees', 'worktrees.noindex'].filter(
              (root) => root !== folder,
            );
            const unread = path.join(project, other);
            await rm(unread, { recursive: true, force: true });
            await writeFile(unread, 'not a folder');
          }

          await reconcileGitPendingWorktrees();
          await settleDetachedWork();
          for (const [file, text] of [
            ['README.md', 'not committed'],
            ['notes.txt', SUITE],
          ])
            expect(await readFile(path.join(to, file), 'utf8')).toBe(text);
          expect(await projects()).toContain(projectId);
          const rows = await readWorkspaceWorktrees(projectId);
          expect(rows.map(({ uuid }) => uuid)).toEqual([worktreeId]);
          expect(rows[0].healthIssue?.gitError).toContain('reconciled, but');
        },
        TIMEOUT_MS,
      );
    });

    it.each<[Way, 'the dialog' | 'the next start']>([
      ['add', 'the dialog'],
      ['join', 'the dialog'],
      ['absorb', 'the next start'],
    ])(
      'a message sent between the copy and the removal arrives, though no window asks again (%s, by %s)',
      async (way, by) => {
        if (by === 'the next start') await interrupted(way);
        const [projectId] = consumedBy[way];
        const chatId = `${projectId}-first`;
        const remove = compositionRecords.removeCompositionWorktree;
        jest
          .spyOn(compositionRecords, 'removeCompositionWorktree')
          .mockImplementationOnce(async (request) => {
            if (way === 'absorb') await selectCopy(copiedInto[0], chatId);
            await daemon.repository.transact(
              worktrees[projectId],
              [
                {
                  type: 'message.upserted',
                  chatId,
                  message: {
                    id: `${chatId}-late`,
                    role: 'user',
                    blocks: [{ type: 'text', text: 'just in time' }],
                    timestamp: 3,
                  },
                },
              ],
              { source: 'renderer-command', mutationId: 'late' },
            );
            await setTurn(projectId, true);
            return remove(request);
          });
        if (by === 'the next start') await reconcileGitPendingWorktrees();
        else await press(way);
        await settleDetachedWork();
        for (const consumed of consumedBy[way])
          expect(await rowsOf(consumed)).toEqual([]);
        await expectSelectedCopy(copiedInto[0], chatId);
        expect(await chatsOf(copiedInto[0])).toEqual(
          saidIn(...(way === 'absorb' ? [SUITE] : []), ...consumedBy[way]).map(
            (line) =>
              line.startsWith(`${chatId}:`) ? `${line} / just in time` : line,
          ),
        );
      },
      TIMEOUT_MS,
    );

    it.each<[Way, 'the next start' | 'Combine again']>([
      ['add', 'the next start'],
      ['join', 'Combine again'],
    ])(
      'finishes a Combine that stopped before the removal, with a message sent since, once (%s, %s)',
      async (way, by) => {
        const response = await interrupted(way);
        const destination = {
          projectId: response.destinationWorkspaceId,
          worktreeId: response.destinationWorktreeId,
        };
        const [projectId] = consumedBy[way];
        const first = `${projectId}-first`;
        const switchSide = way === 'join';
        const selected = switchSide ? `${TOOLS}-second` : first;
        if (switchSide)
          afterCopy = async (): Promise<void> => {
            afterCopy = undefined;
            await selectCopy(destination, selected);
          };
        await sayMore(projectId, 'and later');
        if (switchSide) await sayMore(TOOLS, 'also later', 'second');
        if (by === 'the next start') await reconcileGitPendingWorktrees();
        else await asWindow(way);
        await settleDetachedWork();
        for (const consumed of consumedBy[way])
          expect(await rowsOf(consumed)).toEqual([]);
        await expectSelectedCopy(destination, selected);
        expect(await chatsOf(destination)).toEqual(
          saidIn(...consumedBy[way]).map((line) => {
            if (line.startsWith(`${first}:`)) return `${line} / and later`;
            if (switchSide && line.startsWith(`${selected}:`))
              return `${line} / also later`;
            return line;
          }),
        );
      },
      TIMEOUT_MS,
    );

    it.each<
      [
        Way,
        (
          | 'runs a turn'
          | 'does not answer'
          | 'holds a queued message'
          | 'cannot copy a chat'
        ),
      ]
    >([
      ['add', 'runs a turn'],
      ['join', 'does not answer'],
      ['absorb', 'holds a queued message'],
      ['absorb', 'cannot copy a chat'],
    ])(
      'the next start leaves an interrupted Combine and its copies for later (%s, core-daemon %s)',
      async (way, state) => {
        const response = await interrupted(way);
        const destination = {
          projectId: response.destinationWorkspaceId,
          worktreeId: response.destinationWorktreeId,
        };
        const copied = await chatsOf(destination);
        const { tabsFile: before } =
          await daemon.repository.getState(destination);
        const [projectId] = consumedBy[way];
        await daemon.repository.transact(
          worktrees[projectId],
          [
            {
              type: 'message.upserted',
              chatId: `${projectId}-first`,
              message: {
                id: `${projectId}-first-m1`,
                role: 'user',
                blocks: [{ type: 'text', text: 'the whole of it' }],
                timestamp: 1,
              },
            },
          ],
          { source: 'renderer-command', mutationId: 'whole' },
        );
        if (state === 'runs a turn') startTurn(projectId);
        else if (state === 'does not answer') listUnavailable = true;
        else if (state === 'holds a queued message')
          await setQueued(projectId, true);
        else refused.add(projectId);
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        for (const consumed of consumedBy[way])
          expect(await rowsOf(consumed)).toHaveLength(1);
        expect(await chatsOf(destination)).toEqual(copied);
        const { tabsFile: held } =
          await daemon.repository.getState(destination);
        expect(held.tabs.map(({ id }) => id)).toEqual(
          before.tabs.map(({ id }) => id),
        );

        daemon.running.length = 0;
        listUnavailable = false;
        refused.clear();
        await setQueued(projectId, false);
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        for (const consumed of consumedBy[way])
          expect(await rowsOf(consumed)).toEqual([]);
        expect(await chatsOf(destination)).toEqual(
          saidIn(...(way === 'absorb' ? [SUITE] : []), ...consumedBy[way]).map(
            (line) =>
              line.startsWith(`${projectId}-first:`)
                ? `${projectId}-first: the whole of it`
                : line,
          ),
        );
        if (way === 'absorb')
          expect(
            (await daemon.repository.getState(destination)).tabsFile
              .activeTabId,
          ).toBe(before.activeTabId);
      },
      TIMEOUT_MS,
    );

    it(
      'guard: startup leaves a listed worktree alone that has a checkout of its own again',
      async () => {
        await interrupted('add');
        const checkout = getWorktreeDir(APP, worktrees[APP].worktreeId);
        await rm(checkout);
        await mkdir(checkout);
        await writeFile(path.join(checkout, 'mine.txt'), 'mine');
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        expect(await rowsOf(APP)).toHaveLength(1);
        expect(await readFile(path.join(checkout, 'mine.txt'), 'utf8')).toBe(
          'mine',
        );
      },
      TIMEOUT_MS,
    );

    it.each<Way>(['add'])(
      'pressing Combine again still moves the chats of a Combine that failed before this fix (%s)',
      async (way) => {
        const route = jest.mocked(migrateRoute.adhocMigrateTabsOnDaemon);
        const real = route.getMockImplementation();
        route.mockResolvedValue({ migratedTabIds: [] });
        const failed = await press(way);
        const destination = {
          projectId: failed.destinationWorkspaceId,
          worktreeId: failed.destinationWorktreeId,
        };
        expect(await chatsOf(destination)).toEqual(
          saidIn(...(way === 'absorb' ? [SUITE] : [])),
        );
        if (real) route.mockImplementation(real);
        await expectCombined(way, await asWindow(way));
      },
      TIMEOUT_MS,
    );

    it.each<Way>(['join'])(
      'the clean-up of a worktree that left the list never takes a chat that has not moved (%s)',
      async (way) => {
        const cleanUp = async (): Promise<void> => {
          for (const projectId of consumedBy[way])
            reconcileExternalWorktreeSnapshot(
              projectId,
              await readWorkspaceWorktrees(projectId),
            );
        };
        await cleanUp();
        const before = await everything();
        refused.add(consumedBy[way][0]);
        await expect(asWindow(way)).rejects.toThrow();
        await cleanUp();
        expect(await everything()).toEqual(before);

        refused.clear();
        const response = await press(way);
        await cleanUp();
        await askForChats(response);
        await expectCombined(way, response);
      },
      TIMEOUT_MS,
    );

    describe('unsent text in a chat that a Combine moves', () => {
      type WindowChats = (typeof ChatStoreModule)['useChatStore'];

      const unsent = (text: string): Descendant[] => [
        { type: 'paragraph', children: [{ text }] },
      ];
      const withFile = (
        text: string,
        ...absolutePaths: readonly string[]
      ): Descendant[] => [
        ...absolutePaths.map((absolutePath): Descendant => ({
          type: 'paragraph',
          children: [
            { text: `${text} ` },
            {
              type: 'file-reference',
              displayPath: 'notes.txt',
              absolutePath,
              children: [{ text: '' }],
            },
            { text: ' first' },
          ],
        })),
        { type: 'paragraph', children: [{ text: 'and a second line' }] },
      ];

      function newRootOf(response: Combined, oldRoot: string): string {
        const rewrite = [
          ...response.filePathRewrites,
          ...('joinedWorktree' in response
            ? response.joinedWorktree.filePathRewrites
            : []),
        ].find(({ fromRoot }) => fromRoot === oldRoot);
        if (!rewrite || rewrite.toRoot === oldRoot)
          throw new Error(`No new place for ${oldRoot}`);
        return rewrite.toRoot;
      }

      async function inWindow(
        run: (
          chats: WindowChats,
          drafts: typeof ChatDraftStorageModule,
        ) => Promise<void>,
      ): Promise<void> {
        const { useChatStore } =
          await import('../../../renderer/src/stores/chatStore');
        const { createEmptyTab } =
          await import('../../../renderer/src/stores/chat/tab-utils');
        const drafts =
          await import('../../../renderer/src/lib/chatDraftStorage');
        const { tabDrafts, worktreeChats, selectedWorktree } =
          useChatStore.getState();
        await withWindow(
          () => Promise.reject(new Error('No chat is shown')),
          async () => {
            const nodeCustomEvent = globalThis.CustomEvent;
            globalThis.CustomEvent = globalThis.window.CustomEvent;
            const chatApi: unknown = Reflect.get(
              Object(Reflect.get(globalThis.window, 'api')),
              'chat',
            );
            Reflect.set(
              Object(chatApi),
              'adhocMigrateTabs',
              (
                request: ChatAdhocMigrateTabsRequest,
              ): Promise<ChatAdhocMigrateTabsResponse | null> =>
                migrateRoute.adhocMigrateTabsOnDaemon(request, {
                  reportCopies: true,
                }),
            );
            useChatStore.setState({
              worktreeChats: Object.fromEntries(
                [worktrees[APP], worktrees[TOOLS]].map(
                  ({ projectId, worktreeId }) => [
                    `${projectId}/${worktreeId}`,
                    {
                      activeTabId: `${projectId}-first`,
                      tabs: [`${projectId}-first`, `${projectId}-second`].map(
                        (id) => ({ ...createEmptyTab(), id }),
                      ),
                    },
                  ],
                ),
              ),
            });
            try {
              await run(useChatStore, drafts);
            } finally {
              drafts.flushPendingChatDraftWrites();
              globalThis.CustomEvent = nodeCustomEvent;
              useChatStore.setState({
                tabDrafts,
                worktreeChats,
                selectedWorktree,
              });
            }
          },
        );
      }

      async function moveInWindow(
        chats: WindowChats,
        response: Combined,
      ): Promise<void> {
        const { migrateWorktreeTabsToAdhocWorkspace } = chats.getState();
        if (response.removedSourceWorktree)
          await migrateWorktreeTabsToAdhocWorkspace(response);
        if (!('joinedWorktree' in response)) return;
        const { workspaceId, worktreeId, ...rewrites } =
          response.joinedWorktree;
        await migrateWorktreeTabsToAdhocWorkspace({
          ...response,
          ...rewrites,
          sourceWorkspaceId: workspaceId,
          sourceWorktreeId: worktreeId,
        });
      }

      async function copyFinder(
        response: Combined,
      ): Promise<(sourceId: string) => string> {
        const { tabsFile } = await daemon.repository.getState({
          projectId: response.destinationWorkspaceId,
          worktreeId: response.destinationWorktreeId,
        });
        return (sourceId): string => {
          const copy = tabsFile.tabs.find(
            (tab) => tab.adhocMigrationSource?.tabId === sourceId,
          );
          if (!copy) throw new Error(`Missing copy of ${sourceId}`);
          return copy.id;
        };
      }

      const listCopies = async (
        from: Scope,
        to: Scope,
      ): Promise<CoreChatTabsAdhocMigrateResult['copies']> =>
        (
          await daemon.migrate({
            source: {
              workspaceId: from.projectId,
              worktreeId: from.worktreeId,
            },
            destination: {
              workspaceId: to.projectId,
              worktreeId: to.worktreeId,
            },
            filePathRewrites: [],
            selectedRepoIdRewrites: [],
            admitOnly: true,
            listCopies: true,
          })
        ).copies?.sort((one, other) =>
          one.sourceTabId.localeCompare(other.sourceTabId),
        );

      it.each<Way>(['add', 'join', 'absorb'])(
        'stays in its own chat, also when the chats share a title (%s)',
        async (way) => {
          const moved = consumedBy[way].flatMap((projectId) =>
            ['first', 'second'].map((name) => ({
              id: `${projectId}-${name}`,
              oldRoot: checkoutOf(worktrees[projectId]),
            })),
          );
          for (const projectId of consumedBy[way])
            await daemon.repository.transact(
              worktrees[projectId],
              ['first', 'second'].map((name) => ({
                type: 'tab.metadata_patched' as const,
                tabId: `${projectId}-${name}`,
                patch: { title: 'Same title' },
              })),
              { source: 'renderer-command', mutationId: `title-${projectId}` },
            );
          const response = await press(way);
          const copyOf = await copyFinder(response);
          await inWindow(async (chats, drafts) => {
            for (const { id, oldRoot } of moved)
              chats
                .getState()
                .saveTabDraft(
                  id,
                  withFile(`unsent in ${id}`, path.join(oldRoot, 'notes.txt')),
                );
            await moveInWindow(chats, response);
            for (const { id, oldRoot } of moved) {
              const content = withFile(
                `unsent in ${id}`,
                path.join(newRootOf(response, oldRoot), 'notes.txt'),
              );
              expect(chats.getState().getTabDraft(copyOf(id))).toEqual(content);
              expect(drafts.readChatDraft(copyOf(id))).toEqual({
                kind: 'draft',
                content,
              });
              expect(chats.getState().getTabDraft(id)).toBeUndefined();
            }
          });
        },
        TIMEOUT_MS,
      );

      it(
        'names files at their new place, and only files inside a folder that moved',
        async () => {
          const oldRoot = checkoutOf(worktrees[APP]);
          const response = await press('add');
          const newRoot = newRootOf(response, oldRoot);
          const copy = (await copyFinder(response))(`${APP}-first`);
          const places = [
            [path.join(oldRoot, 'notes.txt'), path.join(newRoot, 'notes.txt')],
            [`${oldRoot}-other/notes.txt`, `${oldRoot}-other/notes.txt`],
            ['/elsewhere/notes.txt', '/elsewhere/notes.txt'],
            ['C:\\Work\\App\\src\\a.ts', 'D:\\combined\\app\\src\\a.ts'],
            ['c:/work/app/b.ts', 'D:\\combined\\app\\b.ts'],
            ['C:\\work\\app\\inner\\c.ts', 'D:\\combined\\inner\\c.ts'],
            ['C:\\work\\app-two\\d.ts', 'C:\\work\\app-two\\d.ts'],
          ];
          await inWindow(async (chats) => {
            chats
              .getState()
              .saveTabDraft(
                `${APP}-first`,
                withFile('see', ...places.map(([before]) => before)),
              );
            await moveInWindow(chats, {
              ...response,
              filePathRewrites: [
                ...response.filePathRewrites,
                { fromRoot: 'C:\\work\\app', toRoot: 'D:\\combined\\app' },
                {
                  fromRoot: 'C:\\work\\app\\inner',
                  toRoot: 'D:\\combined\\inner',
                },
              ],
            });
            expect(chats.getState().getTabDraft(copy)).toEqual(
              withFile('see', ...places.map(([, after]) => after)),
            );
          });
        },
        TIMEOUT_MS,
      );

      const OWNER = 'account:combine';

      async function withReturnedText(
        run: (returned: {
          readonly giveBack: (
            chatId: string,
            text: string,
            how: 'refused' | 'stopped',
            file?: string,
          ) => void;
          readonly resume: (chatId: string) => void;
          readonly saved: () => readonly string[];
          readonly guarded: (scope: Scope) => boolean;
        }) => Promise<void>,
      ): Promise<void> {
        const { useWorkspaceContextStore } =
          await import('../../../renderer/src/stores/workspaceContextStore');
        const inbox = await import('../../../renderer/src/lib/chatDraftInbox');
        const { readPrivateDrafts } =
          await import('../../../renderer/src/lib/privateDraftCopies');
        const { hasPrivateChatWork, usePendingReturns } =
          await import('../../../renderer/src/stores/chat/local-refusal');
        const { useChatStore } =
          await import('../../../renderer/src/stores/chatStore');
        const { identityGeneration, messageOwner, accountEpoch } =
          useWorkspaceContextStore.getState();
        useWorkspaceContextStore.setState({
          identityGeneration: 0,
          messageOwner: OWNER,
        });
        const given = new Set<string>();
        let sent = 0;
        try {
          await run({
            giveBack: (chatId, text, how, file): void => {
              given.add(chatId);
              sent += 1;
              const references = file
                ? [
                    {
                      displayPath: 'notes.txt',
                      absolutePath: file,
                      textStart: text.indexOf('notes.txt'),
                    },
                  ]
                : undefined;
              const taken =
                how === 'refused'
                  ? inbox.returnRefusedText(
                      chatId,
                      text,
                      accountEpoch,
                      references,
                      undefined,
                      `message-${String(sent)}`,
                    )
                  : inbox.deliverChatDraftText(
                      chatId,
                      text,
                      undefined,
                      false,
                      references,
                      { owner: accountEpoch, joins: true },
                    );
              expect(taken).toBe(true);
            },
            resume: inbox.resumePrivateReturn,
            saved: () =>
              readPrivateDrafts(OWNER)
                .map(({ copy }) => copy.chatId)
                .sort(),
            guarded: ({ projectId, worktreeId }) =>
              hasPrivateChatWork(projectId, worktreeId),
          });
        } finally {
          usePendingReturns.setState({ entries: [] });
          for (const chatId of given)
            useChatStore.getState().clearTabDraft(chatId);
          useWorkspaceContextStore.setState({
            identityGeneration,
            messageOwner,
          });
        }
      }

      it(
        'that a refused or stopped message put back moves too, and stays private',
        async () => {
          const oldRoot = checkoutOf(worktrees[APP]);
          const response = await press('add');
          const copyOf = await copyFinder(response);
          const [first, second] = [`${APP}-first`, `${APP}-second`];
          const [toFirst, toSecond] = [copyOf(first), copyOf(second)];
          await inWindow((chats, drafts) =>
            withReturnedText(async ({ giveBack, resume, saved, guarded }) => {
              const { clearTabDraft, getTabDraft, saveTabDraft } =
                chats.getState();
              chats.setState({ worktreeChats: {} });
              giveBack(
                first,
                'refused: notes.txt here',
                'refused',
                path.join(oldRoot, 'notes.txt'),
              );
              giveBack(first, 'refused after it', 'refused');
              saveTabDraft(second, unsent('typed before'));
              giveBack(second, 'stopped', 'stopped');
              expect(saved()).toEqual([first, first, second]);
              expect(guarded(worktrees[APP])).toBe(false);

              await moveInWindow(chats, response);
              expect(getTabDraft(toFirst)).toEqual([
                {
                  type: 'paragraph',
                  children: [
                    { text: 'refused: ' },
                    {
                      type: 'file-reference',
                      displayPath: 'notes.txt',
                      absolutePath: path.join(
                        newRootOf(response, oldRoot),
                        'notes.txt',
                      ),
                      children: [{ text: '' }],
                    },
                    { text: ' here' },
                  ],
                },
              ]);
              expect(drafts.readChatDraft(toFirst)).toEqual({ kind: 'none' });
              expect(getTabDraft(toSecond)).toEqual([
                ...unsent('typed before'),
                ...unsent(''),
                ...unsent('stopped'),
              ]);
              expect(saved()).toEqual([toFirst, toFirst, toSecond].sort());
              expect(getTabDraft(first)).toBeUndefined();
              expect(getTabDraft(second)).toBeUndefined();

              clearTabDraft(toFirst);
              resume(toFirst);
              expect(getTabDraft(toFirst)).toEqual(unsent('refused after it'));
              clearTabDraft(toFirst);
              clearTabDraft(toSecond);
              await moveInWindow(chats, response);
              expect(getTabDraft(toFirst)).toBeUndefined();
              expect(getTabDraft(toSecond)).toBeUndefined();
              expect(saved()).toEqual([]);
            }),
          );
        },
        TIMEOUT_MS,
      );

      it(
        'that a refused message put back stays saved while the combined chat has text, and moves once it is empty',
        async () => {
          const response = await press('add');
          const first = `${APP}-first`;
          const copy = (await copyFinder(response))(first);
          await inWindow((chats) =>
            withReturnedText(async ({ giveBack, saved }) => {
              const { clearTabDraft, getTabDraft, saveTabDraft } =
                chats.getState();
              chats.setState({ worktreeChats: {} });
              giveBack(first, 'refused', 'refused');
              saveTabDraft(copy, unsent('already here'));
              await moveInWindow(chats, response);
              expect(getTabDraft(copy)).toEqual(unsent('already here'));
              expect(saved()).toEqual([first]);

              clearTabDraft(copy);
              await moveInWindow(chats, response);
              expect(getTabDraft(copy)).toEqual(unsent('refused'));
              expect(saved()).toEqual([copy]);
              clearTabDraft(copy);
            }),
          );
        },
        TIMEOUT_MS,
      );

      it(
        'that "Try it" staged moves too, and never over text already in the combined chat',
        async () => {
          const oldRoot = checkoutOf(worktrees[APP]);
          const response = await press('add');
          const copyOf = await copyFinder(response);
          const { readTryItDraft, saveTryItDraft } =
            await import('../../../renderer/src/lib/tryItDraftStorage');
          const [first, second] = [`${APP}-first`, `${APP}-second`];
          const staged = withFile('try', path.join(oldRoot, 'notes.txt'));
          const moved = withFile(
            'try',
            path.join(newRootOf(response, oldRoot), 'notes.txt'),
          );
          await inWindow(async (chats, drafts) => {
            const { clearTabDraft, getTabDraft, saveTabDraft } =
              chats.getState();
            for (const id of [first, second]) {
              saveTryItDraft(id, staged, `staging-${id}`);
              saveTabDraft(id, staged);
            }
            saveTabDraft(copyOf(second), unsent('already here'));
            await moveInWindow(chats, response);
            expect(getTabDraft(copyOf(first))).toEqual(moved);
            expect(readTryItDraft(copyOf(first))).toEqual({
              content: moved,
              stagingIds: [`staging-${first}`],
            });
            expect(drafts.readChatDraft(copyOf(first))).toEqual({
              kind: 'none',
            });
            expect(readTryItDraft(first)).toBeNull();
            expect(getTabDraft(copyOf(second))).toEqual(unsent('already here'));
            expect(readTryItDraft(second)).toEqual({
              content: staged,
              stagingIds: [`staging-${second}`],
            });

            clearTabDraft(copyOf(first));
            await moveInWindow(chats, response);
            expect(getTabDraft(copyOf(first))).toBeUndefined();
          });
        },
        TIMEOUT_MS,
      );

      it(
        'never replaces text already in the combined chat, and a repeated Combine brings no sent text back',
        async () => {
          const response = await press('add');
          const again = await press('add');
          expect(again.reusedWorkspace).toBe(true);
          const copyOf = await copyFinder(response);
          const [first, second] = [`${APP}-first`, `${APP}-second`];
          await inWindow(async (chats, drafts) => {
            const { getTabDraft, saveTabDraft, scheduleTabDraftWrite } =
              chats.getState();
            saveTabDraft(first, unsent('before'));
            scheduleTabDraftWrite(first, unsent('the last edit'));
            saveTabDraft(second, unsent('left behind'));
            saveTabDraft(copyOf(second), unsent('already here'));
            await moveInWindow(chats, response);
            expect(getTabDraft(copyOf(first))).toEqual(unsent('the last edit'));
            expect(getTabDraft(copyOf(second))).toEqual(unsent('already here'));
            expect(drafts.readChatDraft(second)).toEqual({
              kind: 'draft',
              content: unsent('left behind'),
            });

            chats.getState().clearTabDraft(copyOf(first));
            await moveInWindow(chats, again);
            expect(getTabDraft(copyOf(first))).toBeUndefined();
            expect(getTabDraft(copyOf(second))).toEqual(unsent('already here'));
          });
        },
        TIMEOUT_MS,
      );

      interface CombinedEarlier {
        readonly before: SidebarItem[];
        readonly now: SidebarItem[];
        readonly view: ChatStateSnapshot;
        readonly fresh: ChatStateSnapshot;
        readonly savedAfterLoading: (
          view: ChatStateSnapshot,
          projects: SidebarItem[],
          read?: 'early' | 'failed',
        ) => Promise<string[][]>;
      }

      const withTabs = (
        view: ChatStateSnapshot,
        fields: Partial<ChatStateSnapshot['tabsFile']['tabs'][number]>,
      ): ChatStateSnapshot => ({
        ...view,
        tabsFile: {
          ...view.tabsFile,
          tabs: view.tabsFile.tabs.map((tab) => ({ ...tab, ...fields })),
        },
      });

      async function withSavedPrompts(
        run: (combined: CombinedEarlier) => Promise<void>,
      ): Promise<void> {
        const { useProjectsStore } =
          await import('../../../renderer/src/stores/projectsStore');
        const stash =
          await import('../../../renderer/src/lib/promptStashStorage');
        const { items: before } = await readAllSidebarItems();
        const response = await press('add');
        const { items: now } = await readAllSidebarItems();
        const target = {
          projectId: response.destinationWorkspaceId,
          worktreeId: response.destinationWorktreeId,
        };
        const old = `${APP}-first`;
        const copy = (await copyFinder(response))(old);
        const fresh = daemonChatSnapshot(await daemon.snapshot(target));
        const view = withTabs(fresh, { createdAt: '2026-01-01T00:00:00.000Z' });
        const {
          projectInventorySnapshot,
          workspaceRevisions,
          failedWorkspaceIds,
        } = useProjectsStore.getState();
        await inWindow(async (chats) => {
          const opened = chats.getState();
          const release = (): void =>
            chats
              .getState()
              .releaseChatScopeRevisioned(target.projectId, target.worktreeId);
          const save = (id: string, text: string, scope: Scope): void =>
            expect(
              stash.stashPrompt(
                id,
                unsent(text),
                stash.promptStashScope(scope.projectId, scope.worktreeId),
              ),
            ).toBe('stashed');
          chats.setState({
            ensureModelDefaultsLoaded: () =>
              Promise.resolve(opened.modelDefaults),
          });
          save(old, 'Plant the beans', worktrees[APP]);
          save(copy, 'Water the peas', target);
          try {
            await run({
              before,
              now,
              view,
              fresh,
              savedAfterLoading: async (shown, projects, read) => {
                useProjectsStore.setState({
                  projectInventorySnapshot: { projects, startedAt: 0 },
                  workspaceRevisions:
                    read === 'early' ? null : { workspaces: {} },
                  failedWorkspaceIds: new Set(read === 'failed' ? [APP] : []),
                });
                const api: unknown = Reflect.get(globalThis.window, 'api');
                Reflect.set(
                  Object(Reflect.get(Object(api), 'chat')),
                  'getState',
                  () => Promise.resolve(shown),
                );
                release();
                await expect(
                  chats
                    .getState()
                    .hydrateChatScopeRevisioned(
                      target.projectId,
                      target.worktreeId,
                    ),
                ).resolves.toBe('installed');
                return [old, copy].map((id) =>
                  stash.readPromptStash(id).map(stash.promptStashPreview),
                );
              },
            });
          } finally {
            release();
            for (const id of [old, copy]) stash.removePromptStash(id);
            chats.setState(opened, true);
            useProjectsStore.setState({
              projectInventorySnapshot,
              workspaceRevisions,
              failedWorkspaceIds,
            });
          }
        });
      }

      it(
        'that was saved as a prompt comes back to the combined chat after an earlier Combine, beside the prompts that are there',
        async () => {
          await withSavedPrompts(async ({ now, view, savedAfterLoading }) => {
            const both = [[], ['Water the peas', 'Plant the beans']];
            expect(await savedAfterLoading(view, now)).toEqual(both);
            expect(await savedAfterLoading(view, now)).toEqual(both);
          });
        },
        TIMEOUT_MS,
      );

      it(
        'that was saved as a prompt stays in place when the old chat is not named, its worktree may still be there or the window saw the Combine',
        async () => {
          await withSavedPrompts(
            async ({ before, now, view, fresh, savedAfterLoading }) => {
              const older = withTabs(view, { adhocMigrationSource: undefined });
              const others = now.filter(({ id }) => id !== APP);
              const load = savedAfterLoading;
              for (const [when, saved] of [
                ['an older service names no old chat', await load(older, now)],
                ['this window saw the Combine', await load(fresh, now)],
                ['the old worktree is there', await load(view, before)],
                ['the old project is not listed', await load(view, others)],
                [
                  'the old project was not read',
                  await load(view, now, 'failed'),
                ],
                ['the list is an early one', await load(view, now, 'early')],
              ] satisfies [string, string[][]][])
                expect([when, saved]).toEqual([
                  when,
                  [['Plant the beans'], ['Water the peas']],
                ]);
            },
          );
        },
        TIMEOUT_MS,
      );

      it(
        'is handed to the message box when the combined chat is already open',
        async () => {
          const response = await press('add');
          const copy = (await copyFinder(response))(`${APP}-first`);
          await inWindow(async (chats, drafts) => {
            const shown: string[] = [];
            document.addEventListener('canopy:insert-chat-text', (event) => {
              const { detail } = event as CustomEvent<InsertChatTextDetail>;
              if (detail.targetTabId !== copy) return;
              shown.push(detail.text);
              detail.markHandled?.();
            });
            chats.getState().saveTabDraft(`${APP}-first`, unsent('typed here'));
            await moveInWindow(chats, response);
            expect(shown).toEqual(['typed here']);
            expect(drafts.readChatDraft(`${APP}-first`)).toEqual({
              kind: 'none',
            });
          });
        },
        TIMEOUT_MS,
      );

      it(
        'stays where it was typed after a Combine that was undone, and moves with the next one',
        async () => {
          jest
            .spyOn(compositionRecords, 'removeCompositionWorktree')
            .mockRejectedValueOnce(new Error('The list was not written'));
          await expect(press('absorb')).rejects.toThrow(
            'The list was not written',
          );
          await settleDetachedWork();
          expect(copiedInto).not.toEqual([]);
          expect(await listCopies(worktrees[TOOLS], worktrees[SUITE])).toEqual(
            [],
          );

          const response = await press('absorb');
          const copyOf = await copyFinder(response);
          expect(await listCopies(worktrees[TOOLS], worktrees[SUITE])).toEqual(
            [`${TOOLS}-first`, `${TOOLS}-second`].map((sourceTabId) => ({
              sourceTabId,
              destinationTabId: copyOf(sourceTabId),
            })),
          );
          await inWindow(async (chats) => {
            chats.getState().saveTabDraft(`${TOOLS}-first`, unsent('kept'));
            await moveInWindow(chats, response);
            expect(
              chats.getState().getTabDraft(copyOf(`${TOOLS}-first`)),
            ).toEqual(unsent('kept'));
          });
        },
        TIMEOUT_MS,
      );

      it(
        'goes with the newest copy of a chat that was copied twice',
        async () => {
          const move = (): Promise<CoreChatTabsAdhocMigrateResult> =>
            daemon.migrate({
              source: {
                workspaceId: APP,
                worktreeId: worktrees[APP].worktreeId,
              },
              destination: {
                workspaceId: SUITE,
                worktreeId: worktrees[SUITE].worktreeId,
              },
              filePathRewrites: [],
              selectedRepoIdRewrites: [],
            });
          const say = async (scope: Scope, chatId: string): Promise<void> => {
            await daemon.repository.transact(
              scope,
              [
                {
                  type: 'message.upserted',
                  chatId,
                  message: {
                    id: `${chatId}-later`,
                    role: 'user',
                    blocks: [{ type: 'text', text: 'and later' }],
                    timestamp: 2,
                  },
                },
              ],
              { source: 'renderer-command', mutationId: `later-${chatId}` },
            );
          };
          await move();
          const before = await listCopies(worktrees[APP], worktrees[SUITE]);
          const used = before?.find(
            ({ sourceTabId }) => sourceTabId === `${APP}-first`,
          );
          if (!used) throw new Error('Missing the first copy');
          await say(worktrees[SUITE], used.destinationTabId);
          await say(worktrees[APP], `${APP}-first`);
          const [newest] = (await move()).migratedTabIds;
          expect(newest).not.toBe(used.destinationTabId);
          expect(await listCopies(worktrees[APP], worktrees[SUITE])).toEqual(
            before?.map((pair) =>
              pair === used ? { ...pair, destinationTabId: newest } : pair,
            ),
          );
        },
        TIMEOUT_MS,
      );

      it(
        'an older chat service still combines and leaves the text saved, and an older app never gets the new reply',
        async () => {
          const olderParams = CoreChatTabsAdhocMigrateParamsSchema.omit({
            listCopies: true,
          });
          const olderResult = CoreChatTabsAdhocMigrateResultSchema.omit({
            copies: true,
          });
          const migrate = daemon.migrate;
          let refusals = 0;
          jest.spyOn(daemon, 'migrate').mockImplementation(async (params) => {
            if (!olderParams.safeParse(params).success) {
              refusals += 1;
              throw new CanopyClientError({
                kind: 'invalid_argument',
                message: 'Unknown migration field.',
                retry: { kind: 'never' },
              });
            }
            return olderResult.parse(await migrate(params));
          });
          const response = await asWindow('add');
          expect(refusals).toBe(0);
          await inWindow(async (chats, drafts) => {
            chats.getState().saveTabDraft(`${APP}-first`, unsent('still here'));
            await moveInWindow(chats, response);
            expect(drafts.readChatDraft(`${APP}-first`)).toEqual({
              kind: 'draft',
              content: unsent('still here'),
            });
          });
          expect(refusals).toBe(1);
          await expectCombined('add', response);
        },
        TIMEOUT_MS,
      );
    });
  });
}
