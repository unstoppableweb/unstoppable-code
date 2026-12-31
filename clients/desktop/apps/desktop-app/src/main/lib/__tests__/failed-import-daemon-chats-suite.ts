import type * as NodeFsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
  type ExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import { workEntryRegistryLockPath } from '@canopy/core-runtime/node/work-entries';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import type {
  ExternalProjectCandidate,
  ExternalProjectImportItemResult,
} from '@canopy/desktop-shared/types';
import type { CoreExternalProjectImportResult } from '@canopy/protocol/canopy-core';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as scopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import * as workEntryRoute from '../../canopy-runtime/daemon-work-entry-route';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import * as discovery from '../../external-projects/discovery';
import { importExternalProjects } from '../../external-projects/import';
import * as ledgerRoute from '../../external-projects/ledger';
import {
  externalProjectChatDestinationPort,
  externalProjectRegistrationPorts,
} from '../../external-projects/registration-host';
import { purgeArchivedContainer } from '../archived-containers';
import {
  listWorkEntries,
  removeWorkEntryRow,
  updateWorkEntry,
} from '../cowork-work-entries';
import {
  getDataDir,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorkEntriesFilePath,
  getWorktreeAttachmentsDir,
} from '../paths';
import { refreshWorkspaceRegistries } from '../sidebar-items';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import * as purgeQueue from '../worktree-data-purge-queue';
import { pendingWorktreeDataPurges } from '../worktree-data-purge-queue';
import {
  chat,
  startDaemonChats,
  writeJson,
  type DaemonChats,
  type Scope,
} from './archive-restore-daemon-chats-suite';
import {
  readStoresInThisProcess,
  writeOtherAppChats,
  type OtherAppChats,
} from './fixtures/other-app-chats';
import {
  duringWipe,
  isStored,
  refuseWipes,
  saidOnDisk,
  WIPE_STOPS,
} from './fixtures/refused-chat-wipes';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';

const TIMEOUT_MS = 120_000;
const COWORK_PROJECT = 'import-cowork';
type ServeAny = (
  operation: string,
  params: unknown,
  attempt: {
    readonly markReached: () => void;
    readonly markDispatched: () => void;
  },
) => Promise<unknown>;

export function registerFailedImportDaemonChatsSuite(): void {
  describe('a failed import of an outside project while core-daemon owns chat storage', () => {
    let root = '';
    let originalDataDir: string | undefined;
    let closeW5Store: (() => Promise<void>) | undefined;
    let runtime: DesktopCanopyDispatcher;
    let daemon: DaemonChats;

    beforeEach(async () => {
      root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-failed-import-')),
      );
      originalDataDir = process.env.CANOPY_DATA_DIR;
      const dataRoot = path.join(root, 'data');
      process.env.CANOPY_DATA_DIR = dataRoot;
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: COWORK_PROJECT,
            name: 'Imported',
            type: 'cowork',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(COWORK_PROJECT), {
        version: 1,
        type: 'cowork',
        repos: [],
      });
      closeW5Store = await installRoutedW5GoldenStore();
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      await refreshWorkspaceRegistries();
      daemon = await startDaemonChats(dataRoot);
      const real = scopeRoute.createChatScopeRoute;
      const write: DaemonChats['write'] = (...args) => daemon.write(...args);
      jest
        .spyOn(scopeRoute, 'createChatScopeRoute')
        .mockImplementation((options) => real({ ...options, daemon: write }));
      setChatScopeDeletionForTests(
        createChatScopeDeletion({
          route: () => scopeRoute.createChatScopeRoute(),
          revokeScopeSecrets: () => Promise.resolve(),
        }),
      );
      jest
        .spyOn(browserLifecycle, 'withBrowserTaskOwnerRemoval')
        .mockImplementation(
          async (_projectId, _worktreeId, removeOwner, decide) => {
            await decide?.({ browserUsed: false });
            return removeOwner();
          },
        );
      jest
        .spyOn(workEntryRoute, 'prepareWorkEntryRemovalOnDaemon')
        .mockImplementation((projectId, entryId) =>
          Promise.resolve(() => removeWorkEntryRow(projectId, entryId)),
        );
      jest
        .spyOn(browserLifecycle, 'prepareTaskBrowserRetirement')
        .mockResolvedValue(null);
      jest
        .spyOn(browserLifecycle, 'commitTaskBrowserRetirement')
        .mockResolvedValue(false);
    }, TIMEOUT_MS);

    afterEach(async () => {
      try {
        await settleDetachedWork();
        setChatScopeDeletionForTests();
        jest.restoreAllMocks();
        await runtime.shutdown();
        await daemon.release();
      } finally {
        try {
          await closeW5Store?.();
        } finally {
          jest.restoreAllMocks();
          setChatScopeDeletionForTests();
          if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
          else process.env.CANOPY_DATA_DIR = originalDataDir;
          await rm(root, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    }, TIMEOUT_MS);

    const listed = async (): Promise<string[]> =>
      (await listWorkEntries(COWORK_PROJECT)).map(({ id }) => id);
    const imported = async (name: string): Promise<Scope> => {
      const scope = {
        projectId: COWORK_PROJECT,
        worktreeId:
          await externalProjectChatDestinationPort.createWorkEntry(
            COWORK_PROJECT,
          ),
      };
      await daemon.repository.transact(
        scope,
        [{ type: 'tab.created', tab: chat(`${name}-chat`) }],
        { source: 'renderer-command', mutationId: `seed-${name}` },
      );
      const attachments = getWorktreeAttachmentsDir(
        scope.projectId,
        scope.worktreeId,
      );
      await mkdir(attachments, { recursive: true });
      await writeFile(
        path.join(attachments, 'copied.txt'),
        `said in ${name}-file`,
      );
      return scope;
    };
    const undo = ({ projectId, worktreeId }: Scope): Promise<boolean> =>
      externalProjectChatDestinationPort.removeWorkEntry(projectId, worktreeId);
    const said = (): Promise<string[]> => saidOnDisk(getDataDir());
    const deleteTask = async (entryId: string): Promise<void> => {
      await runtime.instruction(
        'core.workEntry.delete',
        { workspaceId: COWORK_PROJECT, entryId },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'desktop-main-work-entries',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.workEntry.write'],
          },
          metadata: { idempotencyKey: 'delete-the-task' },
        },
      );
      await settleDetachedWork();
    };

    it.each(WIPE_STOPS)(
      'CAN-11310: a failed import of an outside project keeps its new Task when the deletion of its chats stops %s, and deleting the Task removes them',
      async (stop) => {
        const renamed = await imported('renamed');
        await updateWorkEntry(COWORK_PROJECT, renamed.worktreeId, {
          title: 'Renamed by a person',
        });
        expect(await undo(renamed)).toBe(false);
        const stuck = await imported('stuck');
        const expectKept = async (): Promise<void> => {
          expect((await listed()).sort()).toEqual(
            [renamed.worktreeId, stuck.worktreeId].sort(),
          );
          expect(await isStored(daemon.directoryOf(stuck))).toBe(true);
          expect(await said()).toEqual(
            expect.arrayContaining([
              'renamed-chat',
              'renamed-file',
              'stuck-file',
            ]),
          );
          expect(await pendingWorktreeDataPurges()).toEqual([]);
        };
        await expectKept();

        const allow = refuseWipes(daemon, stop, () => [stuck]);
        expect(await undo(stuck)).toBe(false);
        allow();
        await expectKept();
        await daemon.release();
        daemon = await startDaemonChats(getDataDir());
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        await expectKept();

        await deleteTask(stuck.worktreeId);
        expect(await listed()).toEqual([renamed.worktreeId]);
        expect(await isStored(daemon.directoryOf(stuck))).toBe(false);
        expect(
          await purgeArchivedContainer(COWORK_PROJECT, stuck.worktreeId, {
            operation: 'core.archive.container.delete',
          }),
        ).toBe(true);
        expect(await said()).toEqual(['renamed-chat', 'renamed-file']);

        const works = await imported('works');
        expect(await undo(works)).toBe(true);
        expect(await listed()).toEqual([renamed.worktreeId]);
        expect(await said()).toEqual(['renamed-chat', 'renamed-file']);
      },
      TIMEOUT_MS,
    );

    describe('CAN-11310: a Task changed by the user while a failed import removes it', () => {
      const taskList = (): string =>
        getWorkspaceWorkEntriesFilePath(COWORK_PROJECT);
      const isPinned = async (scope: Scope): Promise<boolean> =>
        (await listWorkEntries(COWORK_PROJECT)).some(
          ({ id, pinned }) => id === scope.worktreeId && pinned === true,
        );

      it.each([
        ['a new name', { title: 'Renamed by a person' }],
        ['a pin', { pinned: true }],
      ])(
        'stays with all its chats when %s is saved just before the wipe',
        async (_what, change) => {
          const task = await imported('changed');
          const hold = purgeQueue.holdWorktreeDataForCleanup;
          jest
            .spyOn(purgeQueue, 'holdWorktreeDataForCleanup')
            .mockImplementationOnce(async (...args) => {
              expect(
                await updateWorkEntry(COWORK_PROJECT, task.worktreeId, change),
              ).toBe(true);
              return hold(...args);
            });
          expect(await undo(task)).toBe(false);
          await settleDetachedWork();
          expect(await listed()).toEqual([task.worktreeId]);
          expect(await said()).toEqual(['changed-chat', 'changed-file']);
          expect(await pendingWorktreeDataPurges()).toEqual([]);
        },
        TIMEOUT_MS,
      );

      it.each([
        ['succeeds, and the change is refused', false],
        ['fails, and the change is saved', true],
      ])(
        'cannot be changed during the wipe, which %s',
        async (_what, fails) => {
          const task = await imported('changed');
          let answer: boolean | undefined;
          let change: Promise<void> | undefined;
          let duringTheWipe: unknown;
          const stop = duringWipe(daemon, task, async () => {
            change = updateWorkEntry(COWORK_PROJECT, task.worktreeId, {
              pinned: true,
            }).then((updated) => {
              answer = updated;
            });
            await new Promise((resolve) => setTimeout(resolve, 300));
            duringTheWipe = {
              answer,
              locked: await isStored(workEntryRegistryLockPath(taskList())),
            };
            if (fails) throw new Error('These chats cannot be deleted');
          });
          expect(await undo(task)).toBe(!fails);
          stop();
          await change;
          await settleDetachedWork();
          expect(duringTheWipe).toEqual({ answer: undefined, locked: true });
          expect(answer).toBe(fails);
          expect(await listed()).toEqual(fails ? [task.worktreeId] : []);
          expect(await isPinned(task)).toBe(fails);
          expect(await said()).toEqual(
            fails ? ['changed-chat', 'changed-file'] : [],
          );
        },
        TIMEOUT_MS,
      );

      it.each(['cannot be read once', 'is missing', 'is damaged'] as const)(
        'stays with all its chats when the Task list %s',
        async (how) => {
          const task = await imported('changed');
          await updateWorkEntry(COWORK_PROJECT, task.worktreeId, {
            pinned: true,
          });
          const saved = await readFile(taskList(), 'utf8');
          if (how === 'is missing') await rm(taskList());
          else if (how === 'is damaged')
            await writeFile(taskList(), '{ damaged');
          else {
            const files =
              jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
            const read = files.readFile;
            let failed = false;
            jest
              .spyOn(files, 'readFile')
              .mockImplementation((...args: Parameters<typeof read>) => {
                if (failed || args[0] !== taskList()) return read(...args);
                failed = true;
                return Promise.reject(
                  Object.assign(new Error('The disk is busy'), { code: 'EIO' }),
                );
              });
          }
          expect(await undo(task)).toBe(false);
          await settleDetachedWork();
          await writeFile(taskList(), saved);
          expect(await listed()).toEqual([task.worktreeId]);
          expect(await isPinned(task)).toBe(true);
          expect(await said()).toEqual(['changed-chat', 'changed-file']);
          expect(await pendingWorktreeDataPurges()).toEqual([]);
        },
        TIMEOUT_MS,
      );
    });

    describe('CAN-11310: the chats of another app after their import fails', () => {
      const CANDIDATE = 'ext-1';
      const ORIGINALS = [
        'said in claude-original',
        'said in codex-original',
        'said in opencode-original',
        'said in t-three-original',
      ];
      type RecordFault =
        | 'its place cannot be recorded'
        | 'its chats have no room';
      type SaveFault =
        | 'its chats are refused'
        | 'nobody answers its save'
        | 'its save is called refused';
      type CleanUpStop =
        | 'is refused'
        | 'stops partway'
        | 'gets no answer'
        | 'cannot save the Task list';
      let sources: OtherAppChats;
      let originals: Record<string, string>;
      let ledger: ExternalProjectLedgerStore;
      let candidate: ExternalProjectCandidate;
      let fault: RecordFault | SaveFault | undefined;
      let duringImport: (() => Promise<void>) | undefined;
      let removals: jest.SpyInstance;
      let savedClaudeConfigDir: string | undefined;

      const refusal = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'failed_precondition',
          message: 'Refused by this test',
          retry: { kind: 'never' },
        });
      const restart = async (): Promise<void> => {
        await daemon.release();
        daemon = await startDaemonChats(getDataDir(), {
          refusesRetiringTasks: true,
        });
      };
      const restartTheApp = async (): Promise<void> => {
        await restart();
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
      };

      beforeEach(async () => {
        fault = undefined;
        duringImport = undefined;
        await restart();
        savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
        const home = path.join(root, 'home');
        process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
        const folder = path.join(root, 'folder');
        await mkdir(folder);
        sources = await writeOtherAppChats(home, folder);
        originals = await sources.snapshot();
        candidate = {
          id: CANDIDATE,
          providers: ['claude', 'codex', 't3code', 'opencode'],
          surfaces: ['claude-code', 'codex-cli', 't3-code', 'opencode'],
          displayName: 'folder',
          rootPath: folder,
          kind: 'folder',
          status: 'available',
          linkedWorktreePaths: [],
          lastActivityAt: null,
          sessions: [],
          sessionCount: ORIGINALS.length,
          importableSessionCount: ORIGINALS.length,
        };
        jest
          .spyOn(discovery, 'getCachedExternalProjectScan')
          .mockImplementation((scanId) => ({
            scanId,
            scannedAt: '2026-12-01T10:00:00.000Z',
            candidates: [candidate],
            sessionsByCandidate: new Map([[CANDIDATE, sources.sessions]]),
          }));
        jest
          .spyOn(externalProjectRegistrationPorts, 'readItems')
          .mockResolvedValue([
            {
              id: COWORK_PROJECT,
              name: 'Imported',
              type: 'cowork',
              color: 'blue',
              collapsed: false,
              order: 0,
              externalPath: folder,
            },
          ]);
        readStoresInThisProcess();
        removals = jest.spyOn(
          externalProjectChatDestinationPort,
          'removeWorkEntry',
        );

        ledger = createExternalProjectLedgerStore({
          dataRoot: getDataDir(),
          platform: hostPlatformOperatingSystem(),
        });
        const importStep =
          createCoreExternalProjectLedgerModule(ledger).handlers.instructions[
            'core.workspace.externalProjectLedger.import'
          ];
        jest
          .spyOn(ledgerRoute, 'runExternalProjectImportStep')
          .mockImplementation(
            async (action) =>
              (await importStep?.(
                { action },
                {
                  requestId: 'import',
                  caller: {
                    principalId: 'local-desktop-user',
                    clientInstanceId: 'electron-main:external-project-ledger',
                    authorityId: 'local-desktop',
                    interfaceKind: 'desktop',
                    grants: ['core.workspace.externalProjectLedger.host'],
                    dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
                  },
                  metadata: {},
                  signal: new AbortController().signal,
                },
              )) as CoreExternalProjectImportResult,
          );
        jest
          .spyOn(ledgerRoute, 'readExternalProjectImportLedger')
          .mockImplementation(async () => (await ledger.read()).ledger);
        jest
          .spyOn(ledgerRoute, 'recordExternalProjectChatDestination')
          .mockImplementation((place) =>
            fault === 'its place cannot be recorded'
              ? Promise.reject(refusal())
              : ledger.mutate({
                  kind: 'recordChatDestination',
                  ...place,
                  at: new Date().toISOString(),
                }),
          );
        jest
          .spyOn(ledgerRoute, 'recordExternalProjectSessionImports')
          .mockImplementation(async ({ candidateId, sessions, dryRun }) => {
            await duringImport?.();
            if (fault === 'its chats have no room') throw refusal();
            return ledger.mutate({
              kind: 'recordSessionImports',
              candidateId,
              sessions: [...sessions],
              ...(dryRun && { dryRun }),
            });
          });

        const serve = async (
          operation: string,
          params: unknown,
        ): Promise<unknown> => {
          const isSave = operation === 'core.chat.scope.importTabs';
          if (isSave && fault === 'its chats are refused') throw refusal();
          let served: unknown;
          try {
            served = await (daemon.write as unknown as ServeAny)(
              operation,
              params,
              { markReached: () => undefined, markDispatched: () => undefined },
            );
          } catch (error) {
            throw toCanopyClientError(error);
          }
          if (isSave && fault === 'nobody answers its save')
            throw new CanopyOutcomeUnknownError();
          if (isSave && fault === 'its save is called refused') throw refusal();
          return served;
        };
        jest.spyOn(scopeRoute, 'daemonSession').mockResolvedValue({
          instruction: serve,
        } as unknown as ElectronDaemonClient);
      }, TIMEOUT_MS);

      afterEach(() => {
        if (savedClaudeConfigDir === undefined)
          delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      });

      const runImport = async (): Promise<ExternalProjectImportItemResult> => {
        const { results } = await importExternalProjects({
          scanId: 'scan',
          selections: [{ candidateId: CANDIDATE, importChats: true }],
        });
        await settleDetachedWork();
        candidate = {
          ...candidate,
          status: 'already-tracked',
          trackedWorkspaceId: COWORK_PROJECT,
        };
        return results[0];
      };
      const failImport = async (
        why: RecordFault | SaveFault,
      ): Promise<ExternalProjectImportItemResult> => {
        fault = why;
        const result = await runImport();
        fault = undefined;
        duringImport = undefined;
        expect(result.chatsImported + result.chatsReadOnly).toBe(0);
        return result;
      };
      const onlyTask = async (): Promise<string> => {
        const tasks = await listed();
        expect(tasks).toHaveLength(1);
        return tasks[0];
      };
      const chatsIn = async (worktreeId: string): Promise<string[]> => {
        const scope = { projectId: COWORK_PROJECT, worktreeId };
        const existing = { initializeIfMissing: false };
        const { tabsFile } = await daemon.repository.getState(
          scope,
          {},
          existing,
        );
        const chatIds = tabsFile.tabs.map(({ id }) => id);
        if (chatIds.length === 0) return [];
        const { tabsFile: whole } = await daemon.repository.getState(
          scope,
          { chatIds },
          existing,
        );
        return whole.tabs
          .flatMap(({ messages }) => messages)
          .flatMap(({ blocks }) => blocks)
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .sort();
      };
      const expectOriginalsUnchanged = async (): Promise<void> => {
        const now = await sources.snapshot();
        expect(now).toMatchObject(originals);
        const copies = Object.keys(now).filter((file) => !(file in originals));
        for (const copy of copies)
          expect([path.basename(copy), now[copy]]).toEqual([
            path.basename(sources.claudeFile),
            originals[sources.claudeFile],
          ]);
      };
      const recordedChats = async (): Promise<string[]> =>
        Object.keys(
          (await ledger.read()).ledger.imports[CANDIDATE]?.sessions ?? {},
        ).sort();
      const expectEveryChat = async (
        result: ExternalProjectImportItemResult,
        others: string[] = [],
      ): Promise<string> => {
        expect(result.chatsImported + result.chatsReadOnly).toBe(
          ORIGINALS.length,
        );
        expect(result.chatsSkipped).toBe(0);
        const task = await onlyTask();
        expect(await chatsIn(task)).toEqual([...ORIGINALS, ...others].sort());
        expect(await recordedChats()).toEqual(
          sources.sessions.map(({ id }) => id).sort(),
        );
        await expectOriginalsUnchanged();
        return task;
      };

      it.each([
        ['a new project', 'its place cannot be recorded', 'available'],
        ['a new project', 'its chats have no room', 'available'],
        ['a new project', 'its chats are refused', 'available'],
        ['a listed project', 'its place cannot be recorded', 'already-tracked'],
        ['a listed project', 'its chats have no room', 'already-tracked'],
        ['a listed project', 'its chats are refused', 'already-tracked'],
      ] as const)(
        'an import into %s that fails because %s removes its empty Task and changes no original, and the next import brings every chat',
        async (_project, why, status) => {
          if (status === 'already-tracked')
            candidate = {
              ...candidate,
              status,
              trackedWorkspaceId: COWORK_PROJECT,
            };
          await failImport(why);
          expect(removals).toHaveBeenCalledTimes(1);
          expect(await listed()).toEqual([]);
          expect(await recordedChats()).toEqual([]);
          await expectOriginalsUnchanged();
          await restartTheApp();
          expect(await listed()).toEqual([]);

          await expectEveryChat(await runImport());
        },
        TIMEOUT_MS,
      );

      const stopCleanUp = (how: CleanUpStop): (() => void) => {
        if (how === 'stops partway') {
          const created: Scope[] = [];
          const create =
            externalProjectChatDestinationPort.createWorkEntry.bind(
              externalProjectChatDestinationPort,
            );
          const creations = jest
            .spyOn(externalProjectChatDestinationPort, 'createWorkEntry')
            .mockImplementation(async (projectId) => {
              const worktreeId = await create(projectId);
              created.push({ projectId, worktreeId });
              return worktreeId;
            });
          const allow = refuseWipes(daemon, 'partway', () => created);
          return () => {
            creations.mockRestore();
            allow();
          };
        }
        let isDiskFull = false;
        const write = daemon.write;
        const writes = jest
          .spyOn(daemon, 'write')
          .mockImplementation(async (operation, params, attempt) => {
            const isWipe =
              operation === 'core.chat.scope.deletion.complete' &&
              Reflect.get(params, 'wipe') === true;
            if (isWipe && how === 'is refused') throw refusal();
            const served = await write(operation, params, attempt);
            if (isWipe && how === 'gets no answer')
              throw new CanopyOutcomeUnknownError();
            if (isWipe && how === 'cannot save the Task list')
              isDiskFull = true;
            return served;
          });
        const files =
          jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
        const save = files.writeFile;
        const saves = jest
          .spyOn(files, 'writeFile')
          .mockImplementation((...args: Parameters<typeof save>) =>
            isDiskFull &&
            typeof args[0] === 'string' &&
            path.basename(args[0]).startsWith('.work-entries-')
              ? Promise.reject(
                  Object.assign(new Error('The disk is full'), {
                    code: 'ENOSPC',
                  }),
                )
              : save(...args),
          );
        return () => {
          writes.mockRestore();
          saves.mockRestore();
        };
      };

      it.each([
        'stops partway',
        'gets no answer',
        'cannot save the Task list',
      ] as const)(
        'a clean-up that %s leaves an empty Task and every original, and an import brings every chat once that Task is deleted',
        async (how) => {
          const allow = stopCleanUp(how);
          await failImport('its chats are refused');
          allow();
          expect(removals).toHaveBeenCalledTimes(1);
          const kept = await onlyTask();
          const expectNothingLost = async (): Promise<void> => {
            expect(await onlyTask()).toBe(kept);
            expect(await chatsIn(kept)).toEqual([]);
            expect(await recordedChats()).toEqual([]);
            expect(await pendingWorktreeDataPurges()).toEqual([]);
            await expectOriginalsUnchanged();
          };
          await expectNothingLost();
          await restartTheApp();
          await expectNothingLost();

          const refused = await runImport();
          expect(refused.chatsImported + refused.chatsReadOnly).toBe(0);
          expect(refused.chatsSkipped).toBe(ORIGINALS.length);
          expect(refused.message).toContain('Chats could not be saved');
          await expectNothingLost();

          await deleteTask(kept);
          expect(await listed()).toEqual([]);
          expect(await expectEveryChat(await runImport())).not.toBe(kept);
        },
        TIMEOUT_MS,
      );

      it(
        'a clean-up that is refused leaves an empty Task, and the next import brings every chat into it',
        async () => {
          const allow = stopCleanUp('is refused');
          await failImport('its chats are refused');
          allow();
          expect(removals).toHaveBeenCalledTimes(1);
          const kept = await onlyTask();
          expect(await chatsIn(kept)).toEqual([]);
          await expectOriginalsUnchanged();
          await restartTheApp();
          expect(await onlyTask()).toBe(kept);

          expect(await expectEveryChat(await runImport())).toBe(kept);
        },
        TIMEOUT_MS,
      );

      it.each([
        ['nobody answers its save', undefined],
        ['its save is called refused', undefined],
        ['its save is called refused', 'stops partway'],
        ['its save is called refused', 'gets no answer'],
        ['its save is called refused', 'cannot save the Task list'],
      ] as const)(
        'a Task whose chats were saved keeps them all when %s, also if a clean-up would fail (%s), and the next import adds none twice',
        async (why, stop) => {
          const allow = stop && stopCleanUp(stop);
          const writes = jest.spyOn(daemon, 'write');
          await failImport(why);
          const wipes = writes.mock.calls.filter(
            ([, params]) => Reflect.get(params, 'wipe') === true,
          );
          allow?.();
          const task = await onlyTask();
          expect(await chatsIn(task)).toEqual(ORIGINALS);
          expect(removals).not.toHaveBeenCalled();
          expect(wipes).toEqual([]);
          await expectOriginalsUnchanged();
          await restartTheApp();
          expect(await onlyTask()).toBe(task);
          expect(await chatsIn(task)).toEqual(ORIGINALS);

          expect(await expectEveryChat(await runImport())).toBe(task);
        },
        TIMEOUT_MS,
      );

      it.each([
        ['starts a chat in', ['said in own-chat']],
        ['renames', []],
        ['pins', []],
      ])(
        'a Task the user %s while its import fails stays with all its chats, and the next import adds the rest',
        async (what, own) => {
          duringImport = async (): Promise<void> => {
            const [worktreeId] = await listed();
            if (what === 'starts a chat in')
              await daemon.repository.transact(
                { projectId: COWORK_PROJECT, worktreeId },
                [{ type: 'tab.created', tab: chat('own-chat') }],
                { source: 'renderer-command', mutationId: 'own-chat' },
              );
            else
              await updateWorkEntry(
                COWORK_PROJECT,
                worktreeId,
                what === 'pins'
                  ? { pinned: true }
                  : { title: 'Renamed by a person' },
              );
          };
          await failImport('its chats have no room');
          const task = await onlyTask();
          expect(await chatsIn(task)).toEqual(own);
          await expectOriginalsUnchanged();
          await restartTheApp();
          expect(await onlyTask()).toBe(task);
          expect(await chatsIn(task)).toEqual(own);

          expect(await expectEveryChat(await runImport(), own)).toBe(task);
        },
        TIMEOUT_MS,
      );
    });
  });
}
