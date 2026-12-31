import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type * as ArchivedContainers from '../../lib/archived-containers';
import type * as FingerprintStoreModule from '../fingerprint-store';
import {
  SkillSuggestionScheduler,
  type SkillSuggestionSchedulerDeps,
} from '../scheduler';

const PROJECT = 'project-1';
const TASK = 'task-1';
const PROMPT = 'Prepare the weekly release notes for the mobile app';
const DAY_MS = 24 * 60 * 60_000;

type RecordedChat = string | { projectId: string; chatId: string };

type Query = (
  operation: string,
  params: {
    scope: { workspaceId: string; worktreeId: string; chatId?: string };
  },
) => Promise<unknown>;

interface ScanHost {
  readonly asked: string[];
  readonly archivedTabs: object[];
  readonly writes: string[];
  readonly cancelled: () => boolean;
  readonly backfillDone: () => boolean;
  readonly root: string;
  readonly resume: () => void;
  answer: Query;
  history: () => Promise<unknown>;
  busy: () => Promise<boolean>;
  addScope(projectId: string, storageKey: string): Promise<void>;
  record(...chats: RecordedChat[]): Promise<void>;
  recorded(): Promise<string[]>;
  bytes(): Promise<string>;
  turnOff(): void;
  switchAccount(id: string | null): void;
  listRecent(): Promise<unknown>;
  beforeArchiveListing: () => Promise<void>;
  run(): Promise<void>;
}

const directory = (
  live: readonly string[],
  archivedChatIds: readonly string[] = [],
): object => ({
  live: live.map((chatId) => ({
    chatId,
    title: chatId,
    createdAt: new Date(Date.now() - DAY_MS).toISOString(),
    lastActivityAt: new Date(Date.now() - DAY_MS).toISOString(),
  })),
  archivedChatIds,
});

const terminalTab = (chatId: string): object => ({
  id: chatId,
  title: chatId,
  kind: 'chat',
  interfaceMode: 'claude-code',
  createdAt: new Date(Date.now() - DAY_MS).toISOString(),
});

const refusal = (kind: 'unavailable' | 'not_found'): CanopyOperationError =>
  new CanopyOperationError({
    kind,
    message: 'The chats could not be read.',
    retry: { kind: 'never' },
  });

async function withScan(
  use: (host: ScanHost) => Promise<void>,
  options: { readonly backfillDone?: boolean } = {},
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'skill-scan-'));
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  const asked: string[] = [];
  const archivedTabs: object[] = [];
  const writes: string[] = [];
  let cancelled = false;
  let accountId: string | null = 'person-1';
  let generation = 0;
  let backfill: Record<string, unknown> = {
    done: options.backfillDone !== false,
    nextChatIndex: 0,
  };
  const host: Pick<
    ScanHost,
    'answer' | 'history' | 'busy' | 'beforeArchiveListing'
  > = {
    answer: () => Promise.resolve(directory([])),
    history: () => Promise.resolve({ records: [] }),
    busy: () => Promise.resolve(false),
    beforeArchiveListing: () => Promise.resolve(),
  };
  let deps: SkillSuggestionSchedulerDeps | undefined;
  const write = <T>(name: string, result: T): Promise<T> => {
    writes.push(name);
    return Promise.resolve(result);
  };
  const doubles: Record<string, () => object> = {
    '../scheduler': () => ({
      SkillSuggestionScheduler: class {
        constructor(given: SkillSuggestionSchedulerDeps) {
          deps = given;
        }
      },
    }),
    '../daemon-client': () => ({
      skillSuggestionClient: {
        epoch: () => 1,
        purgeMissingWorkspaces: () => Promise.resolve(),
        readScanState: () =>
          Promise.resolve({ suggestions: [], lastScanAt: {}, backfill }),
        expireStale: () => Promise.resolve({ applied: true, expiredIds: [] }),
        markScanned: () => write('markScanned', true),
        commitScan: () => write('commitScan', { applied: true, confirmed: 1 }),
        backfillStart: (_epoch: number, chatIdsSnapshot: string[]) => {
          backfill = { done: false, nextChatIndex: 0, chatIdsSnapshot };
          return write('backfillStart', true);
        },
        backfillAdvance: (_epoch: number, nextChatIndex: number) => {
          backfill = { ...backfill, nextChatIndex };
          return write('backfillAdvance', true);
        },
        backfillComplete: () => {
          backfill = { done: true, nextChatIndex: 0 };
          return write('backfillComplete', true);
        },
      },
    }),
    '../../lib/workspace-context-service': () => ({
      ...jest.requireActual<object>('../../lib/workspace-context-service'),
      getWorkspaceContextService: () => ({
        initialize: () => Promise.resolve(),
        whenIdle: () => Promise.resolve(),
        accountId: () => accountId,
        identityGeneration: () => generation,
        adoptedIdentity: () => ({
          messageOwner: accountId ? `account:${accountId}` : 'signed-out',
        }),
      }),
    }),
    '../../lib/workspace-persistence': () => ({
      ...jest.requireActual<object>('../../lib/workspace-persistence'),
      readWorkspaceOwnership: (id: string) => {
        if (id === 'no-config') return Promise.resolve({ authority: 'absent' });
        if (id === 'unreadable')
          return Promise.resolve({ authority: 'unreadable' });
        return Promise.resolve(
          id === PROJECT
            ? { authority: 'ok' }
            : { authority: 'ok', owner: { organizationId: 'other' } },
        );
      },
    }),
    '../../lib/archived-containers': () => {
      const archives = jest.requireActual<typeof ArchivedContainers>(
        '../../lib/archived-containers',
      );
      return {
        ...archives,
        withArchivedWorkspaceOperationLock: async <T>(
          id: string,
          operation: () => Promise<T>,
        ): Promise<T> => {
          await host.beforeArchiveListing();
          return archives.withArchivedWorkspaceOperationLock(id, operation);
        },
      };
    },
    '../owners': () => ({
      ...jest.requireActual<object>(
        '@canopy/core-runtime/node/catalog/skill-suggestions/owners',
      ),
      readMemberOrganizations: () => Promise.resolve(new Map()),
      memberOrganizationsNow: () => new Map(),
    }),
    '../partition': () => ({
      ...jest.requireActual<object>(
        '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key',
      ),
      resolveTurnPartition: () =>
        Promise.resolve({
          key: 'personal',
          owner: { kind: 'personal' },
          privateWorkspaceId: null,
        }),
    }),
    '../../canopy-runtime/daemon-chat-route': () => ({
      daemonSession: () =>
        Promise.resolve({
          query: (
            operation: string,
            params: Parameters<Query>[1],
          ): Promise<unknown> => {
            const { workspaceId, worktreeId } = params.scope;
            asked.push(`${operation} ${workspaceId}/${worktreeId}`);
            return operation === 'core.chat.history.records.page'
              ? host.history()
              : host.answer(operation, params);
          },
        }),
    }),
    '../../lib/committed-chat-scope': () => ({
      ...jest.requireActual<object>('../../lib/committed-chat-scope'),
      readCommittedChatTurns: () => Promise.resolve({ archivedTabs }),
    }),
    '../../canopy-runtime/daemon-chat-work': () => ({
      ...jest.requireActual<object>('../../canopy-runtime/daemon-chat-work'),
      hasAnyDaemonChatTurn: () => host.busy(),
    }),
  };
  for (const [path, factory] of Object.entries(doubles))
    jest.doMock(path, factory);
  try {
    await jest.isolateModulesAsync(async () => {
      const { resetResolvedCanopyDataDirForTests } =
        await import('@canopy/desktop-shared/canopy-paths');
      resetResolvedCanopyDataDirForTests();
      const gate = await import('../feature-gate');
      gate.setSkillSuggestionsPreference(true);
      const { TimeSlicer } =
        await import('@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer');
      const fingerprints: typeof FingerprintStoreModule =
        await import('../fingerprint-store');
      const { getSkillSuggestionFingerprintsFilePath } =
        await import('../../lib/paths');
      const store = fingerprints.getFingerprintStore();
      await import('../index');
      await use(
        Object.assign(host, {
          root,
          resume: (): void => {
            cancelled = false;
          },
          asked,
          archivedTabs,
          writes,
          cancelled: () => cancelled,
          backfillDone: () => backfill.done === true,
          addScope: async (
            projectId: string,
            storageKey: string,
          ): Promise<void> => {
            const manifests = join(
              root,
              'workspaces',
              projectId,
              'chat-storage-manifests',
            );
            await mkdir(manifests, { recursive: true });
            await writeFile(join(manifests, `${storageKey}.json`), '{}');
          },
          record: async (...chats: RecordedChat[]): Promise<void> => {
            const createdAt = Date.now() - DAY_MS;
            await store.append(
              chats.map((chat) => {
                const { projectId, chatId } =
                  typeof chat === 'string'
                    ? { projectId: PROJECT, chatId: chat }
                    : chat;
                return {
                  kind: 'turn' as const,
                  projectId,
                  worktreeId: TASK,
                  chatId,
                  userMessageId: `message-${chatId}`,
                  partition: 'personal',
                  createdAt,
                  day: fingerprints.localDay(createdAt),
                  excerpt: PROMPT,
                  tokens: ['prepare', 'weekly', 'release', 'notes'],
                  tools: [],
                  status: 'success',
                };
              }),
            );
          },
          recorded: async (): Promise<string[]> =>
            (await store.read())
              .filter(({ kind }) => kind === 'turn')
              .map(({ chatId }) => chatId)
              .sort(),
          bytes: () =>
            readFile(getSkillSuggestionFingerprintsFilePath(), 'utf8'),
          turnOff: () => gate.setSkillSuggestionsPreference(false),
          switchAccount: (id: string | null): void => {
            accountId = id;
            generation += 1;
          },
          listRecent: async (): Promise<unknown> => {
            const { listRecentChats } = await import('../backfill');
            return listRecentChats(Date.now(), () => true);
          },
          run: async (): Promise<void> => {
            if (!deps) throw new Error('The scan was not scheduled.');
            const cancel = (): void => {
              cancelled = true;
            };
            const isCancelled = (): boolean => cancelled;
            const context = {
              slicer: new TimeSlicer({ shouldStop: isCancelled }),
              isCancelled,
              cancel,
            };
            await deps.runPass(context);
          },
        }),
      );
    });
  } finally {
    for (const path of Object.keys(doubles)) forgetDoMock(jest, path);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  }
}

export function registerSkillSuggestionScanSuite(): void {
  describe('CAN-9908: the skill suggestion scan while core-daemon owns the chats', () => {
    it('scans, and drops only the prompts of chats core-daemon no longer lists', async () => {
      await withScan(async (host) => {
        await host.addScope(PROJECT, TASK);
        await host.record('open', 'archived', 'deleted');
        host.answer = (): Promise<unknown> =>
          Promise.resolve(directory(['open'], ['archived']));
        await host.run();
        expect(host.writes).toEqual(['markScanned']);
        expect(await host.recorded()).toEqual(['archived', 'open']);
      });
    });

    it.each(['no-config', 'other-project', 'unreadable'])(
      'keeps prompts only in the skipped project %s when a readable chat was deleted',
      async (projectId) => {
        await withScan(async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.addScope(projectId, TASK);
          await host.record('deleted', { projectId, chatId: 'protected' });
          await host.run();
          expect(host.asked).toEqual([
            `core.chat.directory.list ${PROJECT}/${TASK}`,
            `core.chat.history.records.page ${PROJECT}/home`,
          ]);
          expect(await host.recorded()).toEqual(['protected']);
        });
      },
    );

    it('retries recent listings for unreadable ownership but skips a missing workspace config', async () => {
      await withScan(async (host) => {
        await host.addScope('no-config', TASK);
        expect(await host.listRecent()).toEqual([]);
        await host.addScope('unreadable', TASK);
        expect(await host.listRecent()).toBeNull();
        expect(host.asked).toEqual([]);
      });
    });

    it('starts the retry count over after a complete listing', async () => {
      await withScan(async (host) => {
        await host.addScope(PROJECT, TASK);
        const partial = (): Promise<unknown> =>
          Promise.reject(refusal('unavailable'));
        host.answer = partial;
        expect(await host.listRecent()).toBeNull();
        expect(await host.listRecent()).toBeNull();
        host.answer = (): Promise<unknown> => Promise.resolve(directory([]));
        expect(await host.listRecent()).toEqual([]);
        host.answer = partial;
        expect(await host.listRecent()).toBeNull();
      });
    });

    it('keeps prompts when a refused deletion puts an archive back before releasing the lock', async () => {
      await withScan(async (host) => {
        await host.addScope(PROJECT, TASK);
        await host.record('kept');
        const root = join(
          host.root,
          'workspaces',
          PROJECT,
          'archived-containers',
        );
        const aside = join(
          root,
          '.deleting-archived-1-3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        );
        await mkdir(aside, { recursive: true });
        host.beforeArchiveListing = (): Promise<void> =>
          rename(aside, join(root, 'archived-1'));
        await host.run();
        expect(await host.recorded()).toEqual(['kept']);
        expect(host.writes).toEqual(['markScanned']);
      });
    });

    it('does not read chats while signed out or after the account changes', async () => {
      await withScan(
        async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.addScope('other-project', TASK);
          await host.addScope('app-advisor', TASK);
          host.switchAccount(null);
          await host.run();
          expect(host.asked).toEqual([]);
          host.switchAccount('person-1');
          host.resume();
          host.answer = (): Promise<unknown> => {
            host.switchAccount('person-2');
            return Promise.resolve(directory(['live']));
          };
          await host.run();
          expect(host.asked).toEqual([
            `core.chat.directory.list ${PROJECT}/${TASK}`,
          ]);
          expect(host.writes).toEqual([]);
        },
        { backfillDone: false },
      );
    });

    it('drops no prompt while one chat folder cannot be read', async () => {
      for (const kind of ['unavailable', 'not_found'] as const)
        await withScan(async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.addScope(PROJECT, 'task-2');
          await host.record('open', 'deleted');
          host.answer = (_operation, { scope }): Promise<unknown> =>
            scope.worktreeId === TASK
              ? Promise.resolve(directory(['open']))
              : Promise.reject(refusal(kind));
          await host.run();
          expect(host.asked).toContain(
            `core.chat.directory.list ${PROJECT}/task-2`,
          );
          expect(await host.recorded()).toEqual(['deleted', 'open']);
          expect(host.writes).toEqual(['markScanned']);
        });
    });

    it('drops no prompt while an old chat history list cannot be read', async () => {
      for (const history of [
        (): Promise<unknown> => Promise.reject(refusal('unavailable')),
        (): Promise<unknown> =>
          Promise.resolve({ records: [{ chatId: 'old', unreadable: true }] }),
      ])
        await withScan(async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.record('open', 'deleted');
          host.answer = (): Promise<unknown> =>
            Promise.resolve(directory(['open']));
          host.history = history;
          await host.run();
          expect(await host.recorded()).toEqual(['deleted', 'open']);
          expect(host.writes).toEqual(['markScanned']);
        });
    });

    it('drops no prompt while an archived workspace cannot be read', async () => {
      await withScan(async (host) => {
        await host.addScope(PROJECT, TASK);
        await host.record('open', 'deleted');
        host.answer = (): Promise<unknown> =>
          Promise.resolve(directory(['open']));
        const archived = join(
          host.root,
          'workspaces',
          PROJECT,
          'archived-containers',
          'archived-1',
        );
        await mkdir(archived, { recursive: true });
        await host.run();
        expect(await host.recorded()).toEqual(['deleted', 'open']);
        expect(host.writes).toEqual(['markScanned']);
        await rm(archived, { recursive: true });
        await host.run();
        expect(await host.recorded()).toEqual(['open']);
      });
    });

    it('skips an expired archive and a folder being deleted, but drops no prompt beside a damaged archive', async () => {
      for (const damaged of [false, true])
        await withScan(async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.record('open', 'deleted');
          host.answer = (): Promise<unknown> =>
            Promise.resolve(directory(['open']));
          const archive = async (id: string, text?: string): Promise<void> => {
            const folder = join(
              host.root,
              'workspaces',
              PROJECT,
              'archived-containers',
              id,
            );
            await mkdir(folder, { recursive: true });
            if (text !== undefined)
              await writeFile(join(folder, 'container.json'), text);
          };
          const daysAgo = (days: number): string =>
            new Date(Date.now() - days * DAY_MS).toISOString();
          await archive(
            'expired-1',
            JSON.stringify({
              version: 1,
              kind: 'work-entry',
              id: 'expired-1',
              projectId: PROJECT,
              name: 'Expired',
              createdAt: daysAgo(3),
              archivedAt: daysAgo(2),
              retentionDays: 1,
              expiresAt: daysAgo(1),
              chatCount: 0,
              archivedChatCount: 0,
              executionCount: 0,
            }),
          );
          await archive(
            '.deleting-archived-1-3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
          );
          if (damaged) await archive('damaged-1', '{');
          await host.run();
          const kept = damaged ? ['deleted', 'open'] : ['open'];
          expect(await host.recorded()).toEqual(kept);
          expect(host.writes).toEqual(['markScanned']);
        });
    });

    it('writes nothing once the switch is turned off in the middle', async () => {
      for (const backfillDone of [true, false])
        await withScan(
          async (host) => {
            await host.addScope(PROJECT, TASK);
            await host.record('open', 'deleted');
            const before = await host.bytes();
            host.answer = (): Promise<unknown> => {
              host.turnOff();
              return Promise.resolve(directory(['open']));
            };
            await host.run();
            expect(host.asked).not.toEqual([]);
            expect(host.writes).toEqual([]);
            expect(await host.bytes()).toBe(before);
          },
          { backfillDone },
        );
    });

    it.each(['runs a turn', 'cannot say'])(
      'starts nothing while core-daemon %s, and asks for another try',
      async (state) => {
        await withScan(async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.record('deleted');
          host.busy = (): Promise<boolean> =>
            state === 'runs a turn'
              ? Promise.resolve(true)
              : Promise.reject(new Error('The background service is away.'));
          await host.run();
          expect(host.asked).toEqual([]);
          expect(host.writes).toEqual([]);
          expect(await host.recorded()).toEqual(['deleted']);
          expect(host.cancelled()).toBe(true);
        });
      },
    );

    it('starts after five quiet minutes, and stops for a turn core-daemon starts', async () => {
      const timers: { run: () => void; ms: number }[] = [];
      let active: () => void = () => undefined;
      let works = false;
      let passes = 0;
      let release: () => void = () => undefined;
      let cancelled: () => boolean = () => false;
      const scheduler = new SkillSuggestionScheduler({
        isScanEnabled: (): boolean => true,
        chatsWork: (): Promise<boolean> => Promise.resolve(works),
        subscribeActivity: (listener) => {
          active = listener;
          return (): void => undefined;
        },
        runPass: ({ isCancelled }): Promise<void> => {
          passes += 1;
          cancelled = isCancelled;
          return new Promise((resolve) => {
            release = resolve;
          });
        },
        setTimer: (run, ms): ReturnType<typeof setTimeout> => {
          const timer = { run, ms };
          timers.push(timer);
          return timer as never;
        },
        clearTimer: (timer): void => {
          timers.splice(timers.indexOf(timer as never), 1);
        },
      });
      const settle = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      scheduler.start();
      active();
      active();
      expect(timers.map(({ ms }) => ms)).toEqual([5 * 60_000]);
      timers.pop()?.run();
      expect(passes).toBe(1);
      active();
      await settle();
      expect(cancelled()).toBe(false);
      works = true;
      active();
      await settle();
      expect(cancelled()).toBe(true);
      release();
      await settle();
      expect(timers).toHaveLength(1);
      scheduler.stop();
    });

    it('stops when core-daemon starts a turn during the pass', async () => {
      await withScan(async (host) => {
        await host.addScope(PROJECT, TASK);
        await host.record('open', 'deleted');
        const every = jest.spyOn(globalThis, 'setInterval');
        host.answer = async (): Promise<unknown> => {
          host.busy = (): Promise<boolean> => Promise.resolve(true);
          const recheck = every.mock.calls.find(([, ms]) => ms === 30_000)?.[0];
          if (!recheck) throw new Error('Nothing looks for new turns.');
          recheck();
          await new Promise((resolve) => setImmediate(resolve));
          return directory(['open']);
        };
        try {
          await host.run();
        } finally {
          every.mockRestore();
        }
        expect(host.cancelled()).toBe(true);
        expect(host.writes).toEqual([]);
        expect(await host.recorded()).toEqual(['deleted', 'open']);
      });
    });

    it("finds older prompts in live and archived chats, without Bots or terminal chats and without main's store", async () => {
      await withScan(
        async (host) => {
          await host.addScope(PROJECT, TASK);
          await host.addScope('other-project', TASK);
          await host.addScope('app-advisor', TASK);
          await mkdir(
            join(
              host.root,
              'app-workspaces',
              'app-advisor',
              'chat-storage-manifests',
            ),
            { recursive: true },
          );
          await writeFile(
            join(
              host.root,
              'app-workspaces',
              'app-advisor',
              'chat-storage-manifests',
              'home.json',
            ),
            '{}',
          );
          host.archivedTabs.push(
            { ...terminalTab('archived'), interfaceMode: 'canopy' },
            terminalTab('archived-terminal'),
          );
          host.answer = (operation, { scope }): Promise<unknown> => {
            if (operation === 'core.chat.directory.list')
              return Promise.resolve(
                directory(
                  ['live', 'terminal'],
                  ['archived', 'archived-terminal'],
                ),
              );
            if (operation === 'core.chat.snapshot.get')
              return Promise.resolve({
                tabs: {
                  items: ['live', 'terminal'].map((chatId) => ({
                    chatId,
                    kind: 'chat',
                    settings: {
                      interfaceMode: chatId === 'live' ? 'canopy' : 'auto',
                    },
                  })),
                },
                archives: [],
              });
            expect(operation).toBe('core.chat.transcript.page');
            return Promise.resolve({
              transcriptRevision: 1,
              totalMessages: 1,
              messages: [
                {
                  id: `prompt-${String(scope.chatId)}`,
                  role: 'user',
                  timestamp: Date.now() - DAY_MS,
                  blocks: [{ type: 'text', text: PROMPT }],
                },
              ],
            });
          };
          await host.run();
          expect(host.backfillDone()).toBe(true);
          expect(await host.recorded()).toEqual(['archived', 'live']);
          expect(host.asked.filter((read) => !read.includes(PROJECT))).toEqual(
            [],
          );
          expect(host.writes.at(-1)).toBe('markScanned');
        },
        { backfillDone: false },
      );
    });

    it('reads a chat again on the next pass when core-daemon was away, before it counts as done', async () => {
      await withScan(
        async (host) => {
          await host.addScope(PROJECT, TASK);
          let away = true;
          host.answer = (operation): Promise<unknown> => {
            if (operation === 'core.chat.directory.list')
              return Promise.resolve(directory(['live']));
            if (operation === 'core.chat.snapshot.get')
              return Promise.resolve({ tabs: { items: [] }, archives: [] });
            if (away) return Promise.reject(refusal('unavailable'));
            return Promise.resolve({
              transcriptRevision: 1,
              totalMessages: 1,
              messages: [
                {
                  id: 'prompt-live',
                  role: 'user',
                  timestamp: Date.now() - DAY_MS,
                  blocks: [{ type: 'text', text: PROMPT }],
                },
              ],
            });
          };
          await host.run();
          expect(host.writes).toEqual(['backfillStart']);
          expect(host.cancelled()).toBe(true);
          away = false;
          host.resume();
          await host.run();
          expect(host.backfillDone()).toBe(true);
          expect(await host.recorded()).toEqual(['live']);
        },
        { backfillDone: false },
      );
    });

    it.each([
      ['settles', ['live']],
      ['goes on changing', []],
    ])(
      'reads a chat that changed while it was read once more, and it %s',
      async (then, recorded) => {
        await withScan(
          async (host) => {
            await host.addScope(PROJECT, TASK);
            let revision = 0;
            let changing = true;
            host.answer = (operation, params): Promise<unknown> => {
              if (operation === 'core.chat.directory.list')
                return Promise.resolve(directory(['live']));
              if (operation === 'core.chat.snapshot.get')
                return Promise.resolve({ tabs: { items: [] }, archives: [] });
              const asked: unknown = Reflect.get(params, 'transcriptRevision');
              const tail = asked === undefined;
              if (!tail && asked !== revision)
                return Promise.reject(
                  new CanopyOperationError({
                    kind: 'failed_precondition',
                    code: 'core.chat.transcript.page.invalidState',
                    message: 'The chat transcript could not be loaded.',
                    retry: { kind: 'never' },
                  }),
                );
              const transcriptRevision = revision;
              if (changing) revision += 1;
              return Promise.resolve({
                transcriptRevision,
                totalMessages: 2,
                ...(tail && { before: 1 }),
                messages: [
                  {
                    id: tail ? 'answer' : 'prompt',
                    role: tail ? 'assistant' : 'user',
                    timestamp: Date.now() - DAY_MS,
                    blocks: [{ type: 'text', text: PROMPT }],
                  },
                ],
              });
            };
            await host.run();
            expect(host.writes).toEqual(['backfillStart']);
            expect(host.cancelled()).toBe(true);
            changing = then !== 'settles';
            host.resume();
            await host.run();
            expect(host.backfillDone()).toBe(true);
            expect(await host.recorded()).toEqual(recorded);
          },
          { backfillDone: false },
        );
      },
    );
  });
}
