import { execFile } from 'node:child_process';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import type {
  CanopyJsonValue,
  CoreWorkEntryAutoDeleteArm,
} from '@canopy/protocol/canopy-core';
import {
  createArchiveOnMergeArmer,
  type ArchiveOnMergeArmer,
  type ArchiveOnMergePorts,
} from '@canopy/core-runtime/node/work-entries/auto-delete-on-merge';
import {
  createWorkEntryAutoDeleteStore,
  type WorkEntryAutoDeleteStore,
} from '@canopy/core-runtime/node/work-entries/auto-delete-store';
import {
  repeatingSchedule,
  scheduleActionCases,
  unknownScheduleActions,
} from '../../../../../core-daemon/src/__tests__/archive-on-merge-schedule-cases';
import { createDaemonArchiveOnMergePorts } from '../../../../../core-daemon/src/archive-on-merge';
import { readDaemonChatQueueSnapshot } from '../../canopy-runtime/daemon-chat-live-turns-route';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import { readDaemonChatActiveSessions } from '../../canopy-runtime/daemon-chat-sessions-route';
import type * as SessionsRoute from '../../canopy-runtime/daemon-chat-sessions-route';
import {
  readDaemonChatWork,
  setDaemonChatWorkSourceForTests,
  type SavedHookChat,
} from '../../canopy-runtime/daemon-chat-work';
import { getElectronDaemonConnections } from '../../canopy-runtime/electron-daemon-access';
import { applyAutoArchive, workspaceTargetBusyReasons } from '../auto-archive';
import * as archiveBranches from '../auto-archive-branches';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import { getAutomationsService } from '../../automations/service';
import { readWorkEntriesFile } from '../cowork-work-entries-file';
import {
  setDaemonWorkEntryAutoDeleteSenderForTests,
  type DaemonWorkEntryAutoDeleteSender,
} from '../daemon-work-entry-auto-delete-route';
import type * as AutoDeleteRoute from '../daemon-work-entry-auto-delete-route';
import { registerWaitingHookChats } from '../hook-chat-waiting';
import {
  getArchivedContainerDir,
  getWorkspaceChatTabsFilePath,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorkEntriesFilePath,
} from '../paths';
import { updatePreferencesFile } from '../preferences-store';
import * as sidebarItems from '../sidebar-items';
import {
  armArchiveOnMerge,
  listWorkEntryAutoDeleteSnapshots,
  setWorkEntryAutoDeleteFromAgent,
  startWorkEntryAutoDeleteScheduler,
} from '../work-entry-auto-delete';
import { publishAutoDeleteActivity } from '../work-entry-auto-delete/activity';
import { readArms } from '../work-entry-auto-delete/store';
import { flushWorkspaceTargetTouches } from '../workspace-activity';
import { registerWorkspaceTypes } from '../workspace-registry';
import { chat } from './archive-restore-daemon-chats-suite';
import {
  ageFiles,
  startDaemonChatHostSession,
  type DaemonChatHostSession,
  type TestChatScope,
} from './fixtures/daemon-chat-host-session';

const exec = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1_000;
const LIMIT_DAYS = 7;
const LONG_AGO = new Date(Date.now() - 40 * DAY_MS);
const CHAT = 'chat-daemon';
const FENCE = 'core.chat.scope.deletion.begin';
const QUEUE_READ = 'core.chat.queue.snapshot.get';
const SESSIONS_READ = 'core.chat.sessions.active.list';

export interface AutoDeleteProject {
  readonly projectId: string;
  readonly timeoutMs: number;
  createWorktree(branchName: string): Promise<WorktreeData>;
  archiveFromApp(row: WorktreeData): Promise<unknown>;
  checkoutOf(row: WorktreeData): string;
  rowIds(): Promise<string[]>;
  rowOf(row: WorktreeData): Promise<WorktreeData | undefined>;
  archivedIds(): Promise<string[]>;
}

export function registerAutoDeleteDaemonChatsSuite(
  project: AutoDeleteProject,
): void {
  const runScheduler = async (done: () => Promise<boolean>): Promise<void> => {
    const realSetTimeout = global.setTimeout;
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const now = jest
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + offsetMs);
    const timers = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((handler, timeout, ...args) => {
        if (
          typeof handler === 'function' &&
          handler.name === 'run' &&
          typeof timeout === 'number'
        ) {
          offsetMs += timeout + 5;
          return realSetTimeout(handler, 1, ...args);
        }
        return realSetTimeout(handler, timeout, ...args);
      });
    const scheduler = startWorkEntryAutoDeleteScheduler();
    const until = realNow() + 30_000;
    try {
      while (!(await done())) {
        if (realNow() > until) throw new Error('The timer run did not end.');
        await new Promise((resolve) => realSetTimeout(resolve, 100));
      }
    } finally {
      await scheduler.stop();
      now.mockRestore();
      timers.mockRestore();
    }
  };

  describe("Auto Delete counts core-daemon's chats as use (CAN-9905 C-1)", () => {
    const { projectId, timeoutMs } = project;
    let daemon: DaemonChatHostSession;
    let savedHookChats: readonly SavedHookChat[];
    const checkouts = new Map<string, string>();
    const startDaemon = async (): Promise<void> => {
      daemon = await startDaemonChatHostSession({
        dataRoot: process.env.CANOPY_DATA_DIR ?? '',
        checkoutOf: ({ worktreeId }) => checkouts.get(worktreeId) ?? '',
      });
    };

    beforeEach(async () => {
      savedHookChats = [];
      setDaemonChatWorkSourceForTests({
        savedHookChats: () => Promise.resolve(savedHookChats),
      });
      jest
        .mocked(readDaemonChatActiveSessions)
        .mockImplementation(
          jest.requireActual<typeof SessionsRoute>(
            '../../canopy-runtime/daemon-chat-sessions-route',
          ).readDaemonChatActiveSessions,
        );
      setChatScopeDeletionForTests(
        createChatScopeDeletion({
          revokeScopeSecrets: () => Promise.resolve(),
        }),
      );
      const readAll = sidebarItems.readAllSidebarItems;
      jest
        .spyOn(sidebarItems, 'readAllSidebarItems')
        .mockImplementation(async (...args) => {
          const file = await readAll(...args);
          return {
            ...file,
            items: file.items.map((item) => ({
              ...item,
              autoArchiveDays: LIMIT_DAYS,
            })),
          };
        });
      await startDaemon();
    }, timeoutMs);

    afterEach(async () => {
      jest.useRealTimers();
      await daemon.stop();
      jest
        .mocked(readDaemonChatActiveSessions)
        .mockImplementation(() => Promise.resolve(null));
      jest.mocked(sidebarItems.readAllSidebarItems).mockRestore();
    }, timeoutMs);

    const scopeOf = ({ uuid }: WorktreeData): TestChatScope => ({
      projectId,
      worktreeId: uuid,
    });
    const oldWorktree = async (branch: string): Promise<WorktreeData> => {
      jest.useFakeTimers({
        now: LONG_AGO,
        doNotFake: [
          'nextTick',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
          'queueMicrotask',
          'hrtime',
          'performance',
        ],
      });
      const row = await project.createWorktree(branch);
      await flushWorkspaceTargetTouches();
      jest.useRealTimers();
      checkouts.set(row.uuid, project.checkoutOf(row));
      await daemon.createChat(scopeOf(row), CHAT);
      return row;
    };
    const chatFolder = (scope: TestChatScope, folder: string): string =>
      path.join(
        path.dirname(
          path.dirname(
            getWorkspaceChatTabsFilePath(scope.projectId, scope.worktreeId),
          ),
        ),
        folder,
      );
    const ageChats = async (scope: TestChatScope): Promise<void> => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
      for (const folder of [
        'chat-storage-v2',
        'chat-storage-manifests',
        'chats',
        'chat-archives',
        'chat-journals',
      ])
        await ageFiles(chatFolder(scope, folder), LONG_AGO);
    };
    const queuedIn = async (row: WorktreeData): Promise<number> =>
      ((await readDaemonChatQueueSnapshot(scopeOf(row))) ?? []).reduce(
        (sum, { queue }) => sum + queue.length,
        0,
      );
    const arm = (row: WorktreeData): Promise<unknown> =>
      setWorkEntryAutoDeleteFromAgent({
        workspaceId: projectId,
        targetId: row.uuid,
        chatId: 'orchestrator-chat',
        chatScope: { projectId: 'app-advisor', worktreeId: 'entry' },
        enabled: true,
      });
    const onFence = (work: () => Promise<void>): (() => boolean) => {
      let reached = false;
      daemon.intercept(async ({ operation }) => {
        if (operation !== FENCE || reached) return;
        reached = true;
        await work();
      });
      return () => reached;
    };
    const coworkWith = async (
      workspaceId: string,
      entryIds: readonly string[],
    ): Promise<void> => {
      const at = LONG_AGO.toISOString();
      const write = async (file: string, value: unknown): Promise<void> => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
      };
      await write(getWorkspaceConfigPath(workspaceId), {
        version: 1,
        type: 'cowork',
        repos: [],
        cowork: { createdAt: at },
      });
      await write(getWorkspaceWorkEntriesFilePath(workspaceId), {
        version: 1,
        entries: entryIds.map((id) => ({
          id,
          createdAt: at,
          lastTouchedAt: at,
        })),
      });
      await write(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: workspaceId,
            name: 'Notes',
            type: 'cowork',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      registerWorkspaceTypes(new Map([[workspaceId, 'cowork']]));
      for (const entryId of entryIds)
        checkouts.set(entryId, process.env.CANOPY_DATA_DIR ?? '');
    };
    const expectKept = async (...rows: WorktreeData[]): Promise<void> => {
      const kept = await project.rowIds();
      for (const row of rows) {
        expect(kept).toContain(row.uuid);
        expect((await stat(project.checkoutOf(row))).isDirectory()).toBe(true);
      }
      expect(await project.archivedIds()).toEqual([]);
    };
    const expectStillArmed = async (row: WorktreeData): Promise<void> => {
      await expectKept(row);
      expect(await readArms(projectId)).toMatchObject([
        { targetId: row.uuid, state: 'armed' },
      ]);
    };

    it(
      'deletes a worktree whose chats nobody used, and keeps one that was used, or runs a turn or a command',
      async () => {
        const unused = await oldWorktree('auto/unused');
        const used = await oldWorktree('auto/used-while-away');
        const running = await oldWorktree('auto/turn-runs');
        const command = await oldWorktree('auto/codex-command');
        await daemon.send(scopeOf(running), CHAT, 'm-waits');
        daemon.codexCommands(scopeOf(command), [
          { chatId: CHAT, liveTaskCount: 1 },
        ]);
        for (const row of [unused, running, command])
          await ageChats(scopeOf(row));
        await daemon.send(scopeOf(used), CHAT, 'm-away');
        await daemon.finish('m-away');

        expect(await applyAutoArchive()).toMatchObject([{ status: 'success' }]);
        expect(await project.archivedIds()).toEqual([unused.uuid]);
        await expect(stat(project.checkoutOf(unused))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect((await project.rowIds()).sort()).toEqual(
          expect.arrayContaining(
            [used, running, command].map(({ uuid }) => uuid).sort(),
          ),
        );
        expect(daemon.stopped('m-waits')).toBe(false);
      },
      timeoutMs,
    );

    it(
      'keeps a worktree whose only waiting work is a queued message, also one not loaded since the daemon restarted',
      async () => {
        const restarted = await oldWorktree('auto/queued-before-restart');
        await daemon.send(scopeOf(restarted), CHAT, 'm-cut-off');
        await daemon.send(scopeOf(restarted), CHAT, 'm-saved');
        await daemon.stop();
        await startDaemon();

        const queued = await oldWorktree('auto/queued');
        const scope = scopeOf(queued);
        await daemon.send(scope, CHAT, 'm-first');
        await daemon.send(scope, CHAT, 'm-queued');
        const [chat] = (await readDaemonChatQueueSnapshot(scope)) ?? [];
        const { client } = await getElectronDaemonConnections().get(
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:chat-live-turns',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.write'],
          },
          new AbortController().signal,
        );
        await expect(
          client.instruction('core.chat.queue.entry.update', {
            scope: { workspaceId: projectId, worktreeId: queued.uuid },
            commandId: 'edit-queued',
            chatId: CHAT,
            entryId: chat?.queue[0]?.id ?? '',
            mutation: { kind: 'lock', locked: true, acquisitionId: 'edit-1' },
            _meta: { idempotencyKey: 'edit-queued' },
          }),
        ).resolves.toMatchObject({ outcome: 'applied' });
        await daemon.finish('m-first');
        for (const row of [restarted, queued]) await ageChats(scopeOf(row));
        await expect(readDaemonChatWork(scope)).resolves.toMatchObject({
          runningChatIds: [],
          queuedChatIds: [CHAT],
          backgroundWorkChatIds: [],
        });

        expect(await applyAutoArchive()).toEqual([]);
        await expectKept(restarted, queued);
        expect(daemon.running('m-queued')).toBe(false);
        expect(await queuedIn(queued)).toBe(1);

        const survives = async (): Promise<boolean> =>
          daemon.running('m-saved') || (await queuedIn(restarted)) === 1;
        for (let tries = 0; tries < 200 && !(await survives()); tries += 1)
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(await survives()).toBe(true);
      },
      timeoutMs,
    );

    it(
      'keeps a Cowork entry used only through daemon chats, and one whose turn still runs',
      async () => {
        const cowork = 'notes';
        const at = LONG_AGO.toISOString();
        const ids = ['entry-busy', 'entry-used'];
        for (const [file, value] of [
          [
            getWorkspaceConfigPath(cowork),
            {
              version: 1,
              type: 'cowork',
              repos: [],
              cowork: { createdAt: at },
            },
          ],
          [
            getWorkspaceWorkEntriesFilePath(cowork),
            {
              version: 1,
              entries: ids.map((id) => ({
                id,
                createdAt: at,
                lastTouchedAt: at,
              })),
            },
          ],
          [
            getWorkspaceIndexFilePath(),
            {
              version: 1,
              workspaces: [
                {
                  id: cowork,
                  name: 'Notes',
                  type: 'cowork',
                  color: 'blue',
                  collapsed: false,
                  order: 0,
                },
              ],
            },
          ],
        ] as const) {
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, JSON.stringify(value));
        }
        registerWorkspaceTypes(new Map([[cowork, 'cowork']]));
        for (const worktreeId of ids) {
          const entry = { projectId: cowork, worktreeId };
          checkouts.set(worktreeId, process.env.CANOPY_DATA_DIR ?? '');
          await daemon.createChat(entry, CHAT);
          await daemon.send(entry, CHAT, `m-${worktreeId}`);
          if (worktreeId === 'entry-busy') await ageChats(entry);
          else await daemon.finish(`m-${worktreeId}`);
        }

        expect(await applyAutoArchive()).toEqual([]);
        const { entries } = await readWorkEntriesFile(cowork);
        expect(entries.map(({ id }) => id).sort()).toEqual(ids);
        expect(daemon.stopped('m-entry-busy')).toBe(false);
      },
      timeoutMs,
    );

    it(
      'deletes nothing while the daemon cannot be reached, or does not say what is queued or runs',
      async () => {
        const row = await oldWorktree('auto/daemon-silent');
        await ageChats(scopeOf(row));
        const before = (await project.rowOf(row))?.lastTouchedAt;
        for (const refused of [QUEUE_READ, SESSIONS_READ, FENCE]) {
          daemon.intercept(({ operation }) =>
            operation === refused
              ? Promise.reject(
                  new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'The daemon is not ready.',
                    retry: { kind: 'never' },
                  }),
                )
              : Promise.resolve(),
          );
          expect(await applyAutoArchive()).toEqual([]);
        }
        daemon.intercept(undefined);
        daemon.disconnect();
        expect(await applyAutoArchive()).toEqual([]);
        await expectKept(row);
        expect((await project.rowOf(row))?.lastTouchedAt).toBe(before);
      },
      timeoutMs,
    );

    it.each([
      [
        'a turn starts',
        (scope: TestChatScope): Promise<void> =>
          daemon.send(scope, CHAT, 'm-late'),
        true,
      ],
      [
        'a chat takes a commit',
        (scope: TestChatScope): Promise<void> =>
          daemon.createChat(scope, 'chat-late'),
        false,
      ],
    ])(
      'gives way when %s after the busy check, as the removal closes the chats',
      async (_what, work, runs) => {
        const row = await oldWorktree('auto/late-use');
        await ageChats(scopeOf(row));
        let reached = false;
        daemon.intercept(async ({ operation }) => {
          if (operation !== FENCE || reached) return;
          reached = true;
          await work(scopeOf(row));
        });

        expect(await applyAutoArchive()).toEqual([]);
        expect(reached).toBe(true);
        await expectKept(row);
        expect(daemon.running('m-late')).toBe(runs);
      },
      timeoutMs,
    );

    it(
      'keeps a worktree an agent armed while a hook chat saved before a restart waits in it, and with a message queued as the removal closes its chats',
      async () => {
        const row = await oldWorktree('armed/work-waits');
        await ageChats(scopeOf(row));
        registerWaitingHookChats({
          waiting: () => [],
          tookOver: () => false,
        });
        try {
          savedHookChats = [{ ...scopeOf(row), operationId: 'saved-1' }];
          expect(await arm(row)).toMatchObject({
            ok: true,
            message: expect.stringContaining('Waiting for: 1 hook') as unknown,
          });
          await expectStillArmed(row);
        } finally {
          registerWaitingHookChats({
            waiting: () => [],
            tookOver: () => true,
          });
        }
        savedHookChats = [];
        let reached = false;
        daemon.intercept(async ({ operation }) => {
          if (operation !== FENCE || reached) return;
          reached = true;
          await daemon.send(scopeOf(row), CHAT, 'm-before');
          await daemon.send(scopeOf(row), CHAT, 'm-waiting');
        });
        expect(await arm(row)).toMatchObject({ ok: true });
        expect(reached).toBe(true);
        await expectStillArmed(row);
        expect(await queuedIn(row)).toBe(1);
      },
      timeoutMs,
    );

    it(
      'keeps a Cowork entry whose own core-daemon turn arms it, until that turn is over',
      async () => {
        const entry = { projectId: 'armed-notes', worktreeId: 'entry-own' };
        await coworkWith(entry.projectId, [entry.worktreeId]);
        await daemon.createChat(entry, 'chat-own');
        await daemon.send(entry, 'chat-own', 'm-own');

        await expect(
          setWorkEntryAutoDeleteFromAgent({
            workspaceId: entry.projectId,
            targetId: entry.worktreeId,
            chatId: 'chat-own',
            enabled: true,
          }),
        ).resolves.toMatchObject({
          ok: true,
          message: expect.stringContaining('Waiting for: 1 agent') as unknown,
        });
        const { entries } = await readWorkEntriesFile(entry.projectId);
        expect(entries.map(({ id }) => id)).toEqual([entry.worktreeId]);
        expect(daemon.running('m-own')).toBe(true);
        expect(daemon.stopped('m-own')).toBe(false);
        expect(await readArms(entry.projectId)).toMatchObject([
          { targetId: entry.worktreeId, state: 'armed' },
        ]);
      },
      timeoutMs,
    );

    it(
      'keeps a worktree whose chat store is damaged, also when an agent armed it',
      async () => {
        const row = await oldWorktree('auto/damaged-store');
        await daemon.stop();
        await ageChats(scopeOf(row));
        await writeFile(
          path.join(
            chatFolder(scopeOf(row), 'chat-storage-manifests'),
            path.basename(getWorkspaceChatTabsFilePath(projectId, row.uuid)),
          ),
          '{bad',
        );
        await startDaemon();
        expect(await arm(row)).toMatchObject({
          ok: true,
          message: expect.stringContaining('unreadable chat') as unknown,
        });
        expect(await applyAutoArchive()).toEqual([]);
        await expectStillArmed(row);
      },
      timeoutMs,
    );

    it.each([
      ['directly in', ''],
      ['deeper in', 'transcripts'],
    ])(
      'starts no removal at any check while a symbolic link sits %s its chat storage',
      async (_where, below) => {
        const row = await oldWorktree(`armed/link-${below || 'top'}`);
        await daemon.createChat(scopeOf(row), CHAT);
        await ageChats(scopeOf(row));
        const tabs = getWorkspaceChatTabsFilePath(projectId, row.uuid);
        const storage = path.join(
          path.dirname(path.dirname(tabs)),
          'chat-storage-v2',
          path.basename(tabs, '.json'),
        );
        const target = path.join(project.checkoutOf(row), 'linked-target');
        await writeFile(target, 'keep');
        await symlink(target, path.join(storage, below, 'linked'));
        const stored = async (): Promise<string[]> =>
          (await readdir(storage, { recursive: true })).sort();
        const before = await stored();
        const reached = onFence(() => Promise.resolve());

        expect(await arm(row)).toMatchObject({
          ok: true,
          message: expect.stringContaining(
            'Waiting for: 1 unreadable chat.',
          ) as unknown,
        });
        expect(await applyAutoArchive()).toEqual([]);

        expect(reached()).toBe(false);
        expect(await stored()).toEqual(before);
        expect(await readFile(target, 'utf8')).toBe('keep');
        await expectStillArmed(row);
        daemon.intercept(undefined);
        await expect(project.archiveFromApp(row)).rejects.toThrow();
        expect(await stored()).toEqual(before);
        await expectStillArmed(row);
        await daemon.createChat(scopeOf(row), 'chat-after');
      },
      timeoutMs,
    );

    it.each(['chat-storage-manifests', 'chat-storage-v2'])(
      'finishes a Delete that stopped at %s only when it is asked again, also after core-daemon starts again',
      async (stop) => {
        const row = await oldWorktree(`stopped/${stop}`);
        const tabs = getWorkspaceChatTabsFilePath(projectId, row.uuid);
        const key = path.basename(tabs, '.json');
        const folder = path.join(
          chatFolder(scopeOf(row), 'chat-storage-v2'),
          key,
        );
        const manifest = path.join(
          chatFolder(scopeOf(row), 'chat-storage-manifests'),
          `${key}.json`,
        );
        const files =
          jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
        const remove = files.rm;
        const spy = jest
          .spyOn(files, 'rm')
          .mockImplementation((target, options) =>
            target === (stop === 'chat-storage-v2' ? folder : manifest)
              ? Promise.reject(
                  Object.assign(new Error('busy'), { code: 'EBUSY' }),
                )
              : remove(target, options),
          );
        try {
          await expect(project.archiveFromApp(row)).rejects.toThrow();
        } finally {
          spy.mockRestore();
        }
        await daemon.stop();
        await startDaemon();
        await new Promise<void>((resolve) => setTimeout(resolve, 2_500));

        expect((await stat(folder)).isDirectory()).toBe(true);
        expect(await project.rowIds()).toContain(row.uuid);

        await project.archiveFromApp(row);

        for (const gone of [folder, manifest])
          await expect(stat(gone)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await project.rowIds()).not.toContain(row.uuid);
        expect(await project.archivedIds()).toEqual([row.uuid]);
      },
      timeoutMs,
    );

    const stopChatWipe = (): (() => boolean) => {
      let stopped = false;
      const deletion = createChatScopeDeletion({
        revokeScopeSecrets: () => Promise.resolve(),
      });
      setChatScopeDeletionForTests({
        ...deletion,
        deleteScope: (scope) => {
          if (stopped) return deletion.deleteScope(scope);
          stopped = true;
          return Promise.reject(new Error('The disk stopped'));
        },
      });
      return () => stopped;
    };
    const writeChat = (row: WorktreeData, id: string): Promise<unknown> =>
      daemon.repository.transact(
        scopeOf(row),
        [{ type: 'tab.created', tab: chat(id) }],
        { source: 'renderer-command', mutationId: `write-${id}` },
      );
    const archivedText = async (row: WorktreeData): Promise<string> => {
      const directory = getArchivedContainerDir(projectId, row.uuid);
      let text = '';
      for (const entry of await readdir(directory, {
        recursive: true,
        withFileTypes: true,
      }))
        if (entry.isFile())
          text += await readFile(
            path.join(entry.parentPath, entry.name),
            'utf8',
          );
      return text;
    };

    it(
      'Auto Delete after a stopped Delete keeps a chat written after the stop in the archive',
      async () => {
        const row = await oldWorktree('auto/stopped-then-written');
        await ageChats(scopeOf(row));
        const stopped = stopChatWipe();
        await expect(project.archiveFromApp(row)).rejects.toThrow();
        expect(stopped()).toBe(true);
        await writeChat(row, 'after-stop');
        await ageChats(scopeOf(row));

        expect(await applyAutoArchive()).toMatchObject([{ status: 'success' }]);
        expect(await project.archivedIds()).toEqual([row.uuid]);
        expect(await archivedText(row)).toContain('said in after-stop');
      },
      timeoutMs,
    );

    it(
      'an armed Auto Delete that stopped by itself saves the chats put back while the app was off before its next timer run removes anything',
      async () => {
        const row = await oldWorktree('auto/armed-put-back');
        const key = path.basename(
          getWorkspaceChatTabsFilePath(projectId, row.uuid),
          '.json',
        );
        const folder = path.join(
          chatFolder(scopeOf(row), 'chat-storage-v2'),
          key,
        );
        const manifest = path.join(
          chatFolder(scopeOf(row), 'chat-storage-manifests'),
          `${key}.json`,
        );
        const files =
          jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
        const remove = files.rm;
        let stopped = false;
        const spy = jest
          .spyOn(files, 'rm')
          .mockImplementation((target, options) => {
            if (target !== folder) return remove(target, options);
            stopped = true;
            return Promise.reject(
              Object.assign(new Error('busy'), { code: 'EBUSY' }),
            );
          });
        try {
          await daemon.send(scopeOf(row), CHAT, 'm-armed');
          await arm(row);
          await daemon.finish('m-armed');
          await ageChats(scopeOf(row));
          await runScheduler(() => Promise.resolve(stopped));
        } finally {
          spy.mockRestore();
        }
        expect(await readArms(projectId)).toMatchObject([
          { targetId: row.uuid, state: 'armed' },
        ]);
        await writeChat(row, 'put-back');
        const copy = path.join(
          process.env.CANOPY_DATA_DIR ?? '',
          `put-back-${row.uuid}`,
        );
        await cp(folder, path.join(copy, 'folder'), { recursive: true });
        await cp(manifest, path.join(copy, 'manifest.json'));
        await daemon.stop();
        await rm(folder, { recursive: true, force: true });
        await rm(manifest, { force: true });
        await cp(path.join(copy, 'folder'), folder, { recursive: true });
        await cp(path.join(copy, 'manifest.json'), manifest);
        await startDaemon();
        await ageChats(scopeOf(row));
        expect(await project.rowIds()).toContain(row.uuid);
        expect(await project.archivedIds()).toContain(row.uuid);

        await runScheduler(
          async () => !(await project.rowIds()).includes(row.uuid),
        );
        expect(await project.rowIds()).not.toContain(row.uuid);
        expect(
          (await readArms(projectId)).map(({ targetId }) => targetId),
        ).not.toContain(row.uuid);
        const text = await archivedText(row);
        expect(text).toContain('Prompt m-armed');
        expect(text).toContain('said in put-back');
      },
      timeoutMs,
    );

    it(
      "refuses a send while a Split PR's lock is held or cannot be read, and keeps a message queued before it until it is gone (row 211)",
      async () => {
        const row = await oldWorktree('split/locked');
        const scope = scopeOf(row);
        await daemon.createChat(scope, 'chat-idle');
        let locked = (): Promise<boolean> => Promise.resolve(false);
        daemon.splitLocked(() => locked());
        await daemon.send(scope, CHAT, 'm-first');
        await daemon.send(scope, CHAT, 'm-queued');
        for (const state of [
          (): Promise<boolean> => Promise.reject(new Error('Not readable.')),
          (): Promise<boolean> => Promise.resolve(true),
        ]) {
          locked = state;
          await expect(
            daemon.send(scope, 'chat-idle', 'm-refused'),
          ).rejects.toThrow(/locked while a Split PR is in progress/);
        }
        await daemon.finish('m-first');
        await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
        expect(daemon.running('m-queued')).toBe(false);
        expect(await queuedIn(row)).toBe(1);

        locked = (): Promise<boolean> => Promise.resolve(false);
        for (let tries = 0; tries < 200; tries += 1) {
          if (daemon.running('m-queued')) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        expect(daemon.running('m-queued')).toBe(true);
        expect(daemon.running('m-refused')).toBe(false);
      },
      timeoutMs,
    );
  });

  describe('Archive on merge armed by core-daemon (CAN-9912)', () => {
    const { projectId, timeoutMs } = project;
    let store: WorkEntryAutoDeleteStore;
    let armer: ArchiveOnMergeArmer;
    let ports: ArchiveOnMergePorts;
    let activities: CanopyJsonValue[];
    let app: DaemonWorkEntryAutoDeleteSender;
    let appRecords: jest.Mock<
      ReturnType<DaemonWorkEntryAutoDeleteSender['recordMergeAndArm']>,
      Parameters<DaemonWorkEntryAutoDeleteSender['recordMergeAndArm']>
    >;

    const git = async (cwd: string, ...args: string[]): Promise<string> =>
      (await exec('git', args, { cwd })).stdout;
    const mergeOf = async (
      row: WorktreeData,
    ): Promise<{
      workspaceId: string;
      worktreeId: string;
      mergedHead: string;
      mergedAt: string;
    }> => ({
      workspaceId: projectId,
      worktreeId: row.uuid,
      mergedHead: (
        await git(project.checkoutOf(row), 'rev-parse', 'HEAD')
      ).trim(),
      mergedAt: new Date().toISOString(),
    });
    const connect = (
      daemon: Partial<DaemonWorkEntryAutoDeleteSender>,
    ): void => {
      setDaemonWorkEntryAutoDeleteSenderForTests({
        ...app,
        recordMergeAndArm: appRecords,
        ...daemon,
      });
    };
    beforeEach(async () => {
      const dataRoot = process.env.CANOPY_DATA_DIR ?? '';
      store = createWorkEntryAutoDeleteStore({
        dataRoot,
        platform: process.platform,
        guardBotStorage: () => Promise.resolve(),
        warn: () => undefined,
      });
      activities = [];
      ports = createDaemonArchiveOnMergePorts({
        dataRoot,
        readPreferences: () =>
          Promise.resolve({
            preferences: { archiveOnMerge: true },
            authority: 'ok',
          }),
        git: () => ({
          git: {
            read: (_read, cwd): Promise<string> =>
              git(cwd, 'rev-parse', 'HEAD'),
          },
          writes: {
            run: async (
              _write,
              cwd,
            ): Promise<{ exitCode: number; stdout: string }> => ({
              exitCode: 0,
              stdout: await git(cwd, 'status', '--porcelain'),
            }),
          },
        }),
        automations: {
          get: () =>
            Promise.resolve({
              revision: 'revision',
              state: { version: 1, activities, recentRuns: [] },
            }),
        },
        isSplitLocked: () => Promise.resolve(false),
        info: () => undefined,
        warn: () => undefined,
      });
      armer = createArchiveOnMergeArmer({ store, ports });
      const current = setDaemonWorkEntryAutoDeleteSenderForTests(undefined);
      if (!current) throw new Error('No Auto Delete store is routed.');
      app = current;
      appRecords = jest.fn((request) => app.recordMergeAndArm(request));
      await store.setArchiveOnMerge('2020-01-01T00:00:00.000Z', []);
    }, timeoutMs);

    afterEach(() => {
      setDaemonWorkEntryAutoDeleteSenderForTests(app);
    });

    it(
      'lets the daemon alone check a merge when it can, and does it in the app when an older daemon cannot',
      async () => {
        const row = await project.createWorktree('merge/daemon');
        const merge = { ...(await mergeOf(row)), state: 'merged' as const };
        const stray = path.join(project.checkoutOf(row), 'stray.txt');
        await writeFile(stray, 'work');
        connect({ armOnMerge: (request) => armer.arm(request) });
        await expect(armArchiveOnMerge(merge)).resolves.toBe(false);
        expect(await readArms(projectId)).toEqual([]);

        await rm(stray);
        await expect(armArchiveOnMerge(merge)).resolves.toBe(true);
        await expect(armArchiveOnMerge(merge)).resolves.toBe(false);
        expect(appRecords).not.toHaveBeenCalled();
        expect(
          (await listWorkEntryAutoDeleteSnapshots()).find(
            ({ workspaceId }) => workspaceId === projectId,
          )?.targets[row.uuid],
        ).toMatchObject({ mode: 'delete', origin: 'archive-on-merge' });

        connect({
          armOnMerge: () => Promise.reject(new Error('The daemon stopped.')),
        });
        await expect(armArchiveOnMerge(merge)).rejects.toThrow(
          'The daemon stopped.',
        );
        expect(appRecords).not.toHaveBeenCalled();

        const older = await project.createWorktree('merge/older-daemon');
        connect({});
        await expect(
          armArchiveOnMerge({ ...(await mergeOf(older)), state: 'merged' }),
        ).resolves.toBe(true);
        expect(appRecords).toHaveBeenCalledTimes(1);
        expect(await readArms(projectId)).toHaveLength(2);
      },
      timeoutMs,
    );

    it(
      'archives a merge the daemon armed by itself while the app runs, once, and keeps one that got new work',
      async () => {
        const merged = await project.createWorktree('merge/by-poller');
        const worked = await project.createWorktree('merge/worked-on');
        const listArmedOnMerge = jest.fn(async () => ({
          armed: await store.listMergeArms(),
        }));
        let armed = false;
        let ready = false;
        connect({
          armOnMerge: (request) => armer.arm(request),
          listArmedOnMerge: async () => {
            const answer = await listArmedOnMerge();
            if (armed) return answer;
            armed = true;
            await armer.arm(await mergeOf(merged));
            await armer.arm(await mergeOf(worked));
            await writeFile(
              path.join(project.checkoutOf(worked), 'stray.txt'),
              'work',
            );
            ready = true;
            return { armed: await store.listMergeArms() };
          },
        });
        await runScheduler(
          async () => ready && (await readArms(projectId)).length === 0,
        );

        expect(await project.archivedIds()).toEqual([merged.uuid]);
        await expect(stat(project.checkoutOf(merged))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(
          await readFile(
            path.join(project.checkoutOf(worked), 'stray.txt'),
            'utf8',
          ),
        ).toBe('work');
        await expect(armer.arm(await mergeOf(worked))).resolves.toMatchObject({
          armed: false,
        });
      },
      timeoutMs,
    );

    it.each([
      [
        'the schedules',
        (fail: () => Promise<never>): (() => void) => {
          const read = jest
            .spyOn(getAutomationsService(), 'listForRemoval')
            .mockImplementationOnce(fail);
          return () => read.mockRestore();
        },
      ],
      [
        'the watchers',
        (fail: () => Promise<never>): (() => void) => {
          const read = jest
            .spyOn(getAppAdvisorWatcherService(), 'list')
            .mockImplementationOnce(fail);
          return () => read.mockRestore();
        },
      ],
      [
        'the branch',
        (fail: () => Promise<never>): (() => void) => {
          const read = jest
            .spyOn(archiveBranches, 'readAutoArchiveBranches')
            .mockImplementationOnce(fail);
          return () => read.mockRestore();
        },
      ],
    ] as const)(
      'keeps a mark when nothing answers a call for %s, and archives later',
      async (_what, failOnce) => {
        const row = await project.createWorktree('merge/no-answer');
        await armer.arm(await mergeOf(row));
        connect({
          listArmedOnMerge: async () => ({
            armed: await store.listMergeArms(),
          }),
        });
        const fail = jest.fn((): Promise<never> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'unavailable',
              message: 'The background service stopped.',
              retry: { kind: 'never' },
            }),
          ),
        );
        const restore = failOnce(fail);
        try {
          await runScheduler(
            async () => (await readArms(projectId)).length === 0,
          );
        } finally {
          restore();
        }
        expect(fail).toHaveBeenCalledTimes(1);
        expect(await project.archivedIds()).toEqual([row.uuid]);
      },
      timeoutMs,
    );

    it(
      'waits one minute after failed checks, however often activity repeats them in that minute',
      async () => {
        const row = await project.createWorktree('merge/repeated-no-answer');
        await armer.arm(await mergeOf(row));
        connect({
          listArmedOnMerge: async () => ({
            armed: await store.listMergeArms(),
          }),
        });
        const automations = getAutomationsService();
        const list = automations.listForRemoval.bind(automations);
        const failures = 12;
        const failedAt: number[] = [];
        let archivedAt = Number.NaN;
        const read = jest
          .spyOn(automations, 'listForRemoval')
          .mockImplementation((...args) => {
            if (failedAt.length === failures) return list(...args);
            failedAt.push(Date.now());
            if (failedAt.length < failures)
              publishAutoDeleteActivity(
                'repeated-no-answer',
                new Set([`${projectId}\0${row.uuid}`]),
              );
            return Promise.reject(new Error('The background service stopped.'));
          });
        try {
          await runScheduler(async () => {
            if ((await readArms(projectId)).length > 0) return false;
            archivedAt = Date.now();
            return true;
          });
        } finally {
          read.mockRestore();
        }
        const [first = Number.NaN, ...later] = failedAt;
        expect(later).toHaveLength(failures - 1);
        expect((later.at(-1) ?? Number.NaN) - first).toBeLessThan(60_000);
        expect(archivedAt - first).toBeGreaterThanOrEqual(60_000);
        expect(archivedAt - first).toBeLessThan(2 * 60_000);
        expect(await project.archivedIds()).toEqual([row.uuid]);
      },
      timeoutMs,
    );

    it(
      "keeps the mark of a project core-daemon can't read and leaves out of its list, and archives once it can be read",
      async () => {
        const row = await project.createWorktree('merge/unreadable-project');
        const armsFile = path.join(
          process.env.CANOPY_DATA_DIR ?? '',
          'workspaces',
          projectId,
          'work-entry-auto-delete.json',
        );
        const away = `${armsFile}.away`;
        const lists: number[] = [];
        const seen: unknown[] = [];
        let readable = true;
        connect({
          listArmedOnMerge: async () => {
            if (lists.length === 0) await armer.arm(await mergeOf(row));
            const armed = await store.listMergeArms();
            lists.push(armed.length);
            if (lists.length === 1) {
              await rename(armsFile, away);
              await mkdir(armsFile);
              readable = false;
              seen.push(
                await readArms(projectId).catch(() => 'the app cannot read it'),
              );
            } else if (!readable) {
              seen.push(await project.rowIds());
              await rm(armsFile, { recursive: true });
              await rename(away, armsFile);
              readable = true;
            }
            return { armed };
          },
        });
        await runScheduler(
          async () =>
            lists.length > 1 &&
            readable &&
            (await readArms(projectId)).length === 0,
        );

        expect(lists.slice(0, 2)).toEqual([1, 0]);
        expect(seen).toEqual(['the app cannot read it', [row.uuid]]);
        expect(await project.archivedIds()).toEqual([row.uuid]);
      },
      timeoutMs,
    );

    it(
      'finds the worktree of a repeating schedule the same way as core-daemon, for every kind of action',
      async () => {
        const row = await project.createWorktree('merge/schedules');
        const target = await ports.readTarget(projectId, row.uuid);
        if (!target) throw new Error('No worktree to read.');
        const mergedPullRequest = {
          ...(await mergeOf(row)),
          state: 'merged' as const,
        };
        const candidate = {
          surface: 'single-repo' as const,
          workspaceId: projectId,
          workspaceName: 'Project',
          targetId: row.uuid,
          targetName: row.branchName,
          createdAt: row.createdAt,
          inactivityDays: 0,
          worktree: row,
        };
        connect({});
        const answers = async (
          action: CanopyJsonValue,
        ): Promise<{ arming: boolean; busy: boolean; daemon: boolean }> => {
          const activity = repeatingSchedule(action);
          activities = [activity];
          const snapshot = {
            activities,
            recentRuns: [],
            unavailable: [],
            interrupted: false,
          };
          const list = jest
            .spyOn(getAutomationsService(), 'listForRemoval')
            .mockResolvedValue(snapshot as never);
          try {
            const armed = await armArchiveOnMerge(mergedPullRequest);
            if (armed)
              await store.disarm({
                workspaceId: projectId,
                targetId: row.uuid,
              });
            await store.setArchiveOnMerge('2020-01-01T00:00:00.000Z', []);
            const reasons = await workspaceTargetBusyReasons(candidate, {
              listWatchers: () => Promise.resolve([]),
              listAutomations: () => Promise.resolve(snapshot as never),
              isRuntimeBusy: () => Promise.resolve(false),
              listWorkEntryChatSummaries: () => Promise.resolve([]),
            });
            return {
              arming: !armed,
              busy: reasons.includes('scheduled workflow'),
              daemon: (await ports.heldReason(target)) !== undefined,
            };
          } finally {
            list.mockRestore();
          }
        };
        for (const { name, action, namesWorktree } of scheduleActionCases(
          projectId,
          row.uuid,
        ))
          expect([name, await answers(action)]).toEqual([
            name,
            {
              arming: namesWorktree,
              busy: namesWorktree,
              daemon: namesWorktree,
            },
          ]);
        for (const { name, action } of unknownScheduleActions(
          projectId,
          row.uuid,
        ))
          if (action !== null)
            expect([name, await answers(action)]).toEqual([
              name,
              { arming: false, busy: false, daemon: true },
            ]);

        const byOldName = repeatingSchedule({
          type: 'worktree_pipeline',
          pipelineId: 'daily',
          pipelineSource: 'user',
          target: { kind: 'global' },
          inputs: { task_id: 'old-name' },
        });
        for (const [storageKey, reasons] of [
          ['old-name', ['scheduled workflow']],
          ['other-name', []],
        ] as const)
          await expect(
            workspaceTargetBusyReasons(
              { ...candidate, worktree: { ...row, storageKey } },
              {
                listWatchers: () => Promise.resolve([]),
                listAutomations: () =>
                  Promise.resolve({
                    activities: [byOldName],
                    recentRuns: [],
                  } as never),
                isRuntimeBusy: () => Promise.resolve(false),
                listWorkEntryChatSummaries: () => Promise.resolve([]),
              },
            ),
          ).resolves.toEqual(reasons);
      },
      timeoutMs,
    );

    it(
      'keeps marked worktrees that a repeating schedule names in its inputs, and archives an unrelated one',
      async () => {
        const byProjectWorkflow = await project.createWorktree('merge/input');
        const byTaskOnly = await project.createWorktree('merge/task-only');
        const unrelated = await project.createWorktree('merge/unrelated');
        for (const row of [byProjectWorkflow, byTaskOnly, unrelated])
          await armer.arm(await mergeOf(row));
        const workflow = {
          type: 'worktree_pipeline',
          pipelineId: 'daily',
          target: { kind: 'global' },
        };
        const list = jest
          .spyOn(getAutomationsService(), 'listForRemoval')
          .mockResolvedValue({
            activities: [
              {
                ...repeatingSchedule({
                  ...workflow,
                  pipelineSource: 'project',
                  inputs: {
                    project_id: projectId,
                    task_id: byProjectWorkflow.uuid,
                  },
                }),
                id: 'by-project-workflow',
              },
              {
                ...repeatingSchedule({
                  ...workflow,
                  pipelineSource: 'user',
                  inputs: { task_id: byTaskOnly.uuid },
                }),
                id: 'by-task-only',
              },
            ],
            recentRuns: [],
            unavailable: [],
            interrupted: false,
          } as never);
        try {
          connect({
            listArmedOnMerge: async () => ({
              armed: await store.listMergeArms(),
            }),
          });
          await runScheduler(
            async () => (await readArms(projectId)).length === 0,
          );
        } finally {
          list.mockRestore();
        }
        expect(await project.archivedIds()).toEqual([unrelated.uuid]);
        expect(await project.rowIds()).toEqual(
          expect.arrayContaining([byProjectWorkflow.uuid, byTaskOnly.uuid]),
        );
      },
      timeoutMs,
    );

    describe('a newer merge armed between the read and the write of the app', () => {
      const commit = (row: WorktreeData): Promise<string> =>
        git(
          project.checkoutOf(row),
          'commit',
          '--quiet',
          '--allow-empty',
          '-m',
          'more work',
        );
      const armNewerBeforeWrite = (
        row: WorktreeData,
        armNewer: () => Promise<unknown>,
      ): void => {
        let armed: Promise<unknown> | undefined;
        const first = (targetId: string): Promise<unknown> | undefined =>
          targetId === row.uuid ? (armed ??= armNewer()) : undefined;
        connect({
          armOnMerge: (request) => armer.arm(request),
          listArmedOnMerge: async () => ({
            armed: await store.listMergeArms(),
          }),
          upsert: async (workspaceId, targetId, arm, signal) => {
            await first(targetId);
            return app.upsert(workspaceId, targetId, arm, signal);
          },
          disarm: async (workspaceId, targetId, signal) => {
            await first(targetId);
            return app.disarm(workspaceId, targetId, signal);
          },
          replaceExpected: async ({ arm, ...request }) => {
            await first(request.targetId);
            return arm
              ? store.set({ ...request, mode: 'upsert', arm })
              : store.disarm(request);
          },
        });
      };

      it(
        'is not removed with the old mark, and the worktree is archived',
        async () => {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            deleteBranchOnArchive: false,
          }));
          const row = await project.createWorktree('merge/newer-remove');
          await armer.arm(await mergeOf(row));
          await commit(row);
          armNewerBeforeWrite(row, async () => armer.arm(await mergeOf(row)));
          await runScheduler(
            async () => (await readArms(projectId)).length === 0,
          );
          expect(await project.archivedIds()).toEqual([row.uuid]);
        },
        timeoutMs,
      );

      it(
        'is not removed when the sidebar drops the mark of a branch renamed since',
        async () => {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            deleteBranchOnArchive: false,
          }));
          const row = await project.createWorktree('merge/newer-listed');
          await armer.arm(await mergeOf(row));
          const [mark] = (await store.list({ workspaceId: projectId })).arms;
          if (!mark) throw new Error('No mark to change.');
          await store.set({
            mode: 'upsert',
            workspaceId: projectId,
            targetId: row.uuid,
            arm: {
              ...mark,
              identity: { ...mark.identity, branchName: 'merge/old-name' },
            },
          });
          await commit(row);
          armNewerBeforeWrite(row, async () => armer.arm(await mergeOf(row)));
          await listWorkEntryAutoDeleteSnapshots();
          expect(await readArms(projectId)).toMatchObject([
            { mergedHead: (await mergeOf(row)).mergedHead },
          ]);
          await runScheduler(
            async () => (await readArms(projectId)).length === 0,
          );
          expect(await project.archivedIds()).toEqual([row.uuid]);
        },
        timeoutMs,
      );

      it(
        'is not overwritten by the question about the old one',
        async () => {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            deleteBranchOnArchive: true,
          }));
          const row = await project.createWorktree('merge/newer-write');
          await commit(row);
          await armer.arm(await mergeOf(row));
          armNewerBeforeWrite(row, async () => {
            await commit(row);
            return armer.arm(await mergeOf(row));
          });
          await runScheduler(async () =>
            (await readArms(projectId)).some(
              ({ state }) => state === 'awaiting-branch-confirmation',
            ),
          );
          expect(await readArms(projectId)).toMatchObject([
            { mergedHead: (await mergeOf(row)).mergedHead },
          ]);
          expect(await project.rowIds()).toContain(row.uuid);
        },
        timeoutMs,
      );

      it(
        'does not bring back a mark that was cancelled meanwhile',
        async () => {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            deleteBranchOnArchive: true,
          }));
          const row = await project.createWorktree('merge/cancelled');
          await commit(row);
          await armer.arm(await mergeOf(row));
          let cancelled = false;
          armNewerBeforeWrite(row, async () => {
            await store.disarm({
              workspaceId: projectId,
              targetId: row.uuid,
            });
            cancelled = true;
          });
          let looks = 0;
          await runScheduler(async () => {
            await readArms(projectId);
            return cancelled && (looks += 1) > 5;
          });
          expect(await readArms(projectId)).toEqual([]);
          expect(await project.rowIds()).toContain(row.uuid);
        },
        timeoutMs,
      );

      it(
        'keeps the read and then the write for an older core-daemon',
        async () => {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            deleteBranchOnArchive: true,
          }));
          const stale = await project.createWorktree('merge/older-remove');
          await armer.arm(await mergeOf(stale));
          await commit(stale);
          const asked = await project.createWorktree('merge/older-write');
          await commit(asked);
          await armer.arm(await mergeOf(asked));
          const sent: unknown[][] = [];
          connect({
            listArmedOnMerge: async () => ({
              armed: await store.listMergeArms(),
            }),
            upsert: (...args) => {
              sent.push(['set', args[1], args[2].state, args.length]);
              return app.upsert(...args);
            },
            disarm: (...args) => {
              sent.push(['disarm', args[1], args.length]);
              return app.disarm(...args);
            },
          });
          await runScheduler(async () => {
            const marks = await readArms(projectId);
            return (
              marks.length === 1 &&
              marks[0]?.state === 'awaiting-branch-confirmation'
            );
          });
          expect(sent).toHaveLength(2);
          expect(sent).toEqual(
            expect.arrayContaining([
              ['disarm', stale.uuid, 3],
              ['set', asked.uuid, 'awaiting-branch-confirmation', 4],
            ]),
          );
          expect(await project.archivedIds()).toEqual([]);
        },
        timeoutMs,
      );

      it('sends the evaluated mark only to a core-daemon that knows it', async () => {
        const access = '../../canopy-runtime/electron-daemon-access';
        const revisions = new Map<string, number>();
        const sent: [string, unknown][] = [];
        const client = {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true, schemaRevisions: revisions },
          instruction: (
            operation: string,
            params: unknown,
          ): Promise<unknown> => {
            sent.push([operation, params]);
            return Promise.resolve({ storedMarkDiffers: true });
          },
        };
        const loaded: { route?: typeof AutoDeleteRoute } = {};
        await jest.isolateModulesAsync(async () => {
          jest.doMock(access, () => ({
            ...jest.requireActual<object>(access),
            getElectronDaemonConnections: (): unknown => ({
              get: (): Promise<unknown> =>
                Promise.resolve({ client, signal: client.signal }),
            }),
            getElectronDaemonFilesContext: (): Promise<unknown> =>
              Promise.resolve({
                authorityId: 'local-desktop',
                canonicalDataRoot: process.env.CANOPY_DATA_DIR,
              }),
            onElectronDaemonLeaseActive: () => (): void => undefined,
          }));
          loaded.route = await import('../daemon-work-entry-auto-delete-route');
        });
        jest.dontMock(access);
        const { route } = loaded;
        if (!route) throw new Error('The route was not loaded.');

        const targetId = '44444444-4444-4444-8444-444444444444';
        const mark: CoreWorkEntryAutoDeleteArm = {
          targetId,
          targetKind: 'worktree',
          mode: 'delete',
          teardown: 'error',
          unmergedLocalBranchDelete: 'ask',
          state: 'armed',
          armedAt: '2026-12-10T00:00:00.000Z',
          identity: { createdAt: '2026-12-01T00:00:00.000Z' },
          mergedHead: 'a'.repeat(40),
        };
        const operations = [
          'core.workEntry.autoDelete.set',
          'core.workEntry.autoDelete.disarm',
        ];
        const replace = (
          arm?: CoreWorkEntryAutoDeleteArm,
        ): Promise<unknown> | undefined =>
          route.replaceExpectedArmInDaemon(projectId, targetId, arm, mark);
        for (const revision of [undefined, 1]) {
          revisions.clear();
          if (revision !== undefined)
            for (const operation of operations)
              revisions.set(operation, revision);
          await expect(replace(mark)).resolves.toBeNull();
          await expect(replace()).resolves.toBeNull();
        }
        expect(sent).toEqual([]);

        for (const operation of operations) revisions.set(operation, 2);
        await expect(replace(mark)).resolves.toMatchObject({
          storedMarkDiffers: true,
        });
        await expect(replace()).resolves.toMatchObject({
          storedMarkDiffers: true,
        });
        const expected = {
          armedAt: mark.armedAt,
          mergedHead: 'a'.repeat(40),
        };
        expect(sent).toEqual([
          [
            operations[0],
            {
              mode: 'upsert',
              workspaceId: projectId,
              targetId,
              arm: mark,
              expected,
            },
          ],
          [operations[1], { workspaceId: projectId, targetId, expected }],
        ]);
      });
    });
  });
}
