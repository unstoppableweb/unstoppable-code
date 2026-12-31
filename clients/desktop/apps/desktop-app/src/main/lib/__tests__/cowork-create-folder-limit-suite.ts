import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs, { access, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { createWorkEntryCreateHandler } from '@canopy/core-runtime/node/work-entries/daemon-lifecycle-writes';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  checkCoworkFolderInDaemon,
  type DaemonCoworkFolderCheckOptions,
} from '../../../../../core-daemon/src/cowork-folder-check';
import { createDaemonWorkEntryLifecycleHosts } from '../../../../../core-daemon/src/work-entry-lifecycle-writes';
import * as WorkEntryRoute from '../../canopy-runtime/daemon-work-entry-route';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { registerIpcHandler } from '../../ipc/register';
import { registerWorkEntryHandlers } from '../../ipc/work-entries';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  type DaemonWorktreeSettingsClient,
} from '../daemon-worktree-settings-route';
import { getWorkspacesRootDir } from '../paths';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
} from '../workspace-registry';

const LIMIT_MS = 30_000;
const TITLE = "The project folder isn't answering, so the task wasn't created.";
const NOT_ANSWERING = {
  payload: {
    kind: 'unavailable',
    code: 'core.workEntry.workspaceUnavailable',
    message: TITLE,
  },
};

interface Project {
  readonly id: string;
  readonly folder: string;
  readonly registry: string;
}

interface Watched {
  result: unknown;
}

interface Stuck {
  readonly asked: Promise<void>;
  readonly looks: () => number;
  readonly release: () => void;
}

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function watch(promise: Promise<unknown>): Watched {
  const watched: Watched = { result: 'waiting' };
  const settle = (result: unknown): void => {
    watched.result = result;
  };
  void promise.then(settle, settle);
  return watched;
}

function until(done: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    let left = 400;
    const poll = setInterval(() => {
      left -= 1;
      if (!done() && left > 0) return;
      clearInterval(poll);
      resolve();
    }, 5);
  });
}

async function outcome(watched: Watched): Promise<unknown> {
  await until(() => watched.result !== 'waiting');
  return watched.result;
}

async function withFakeTimeouts(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers({
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
    ],
  });
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

async function withStuckFolder(
  folder: string,
  run: (stuck: Stuck) => Promise<void>,
): Promise<void> {
  const stat = fs.stat;
  const late = await stat(folder).then(
    (found) => (): Stats => found,
    (error: unknown) => (): never => {
      throw error;
    },
  );
  let looks = 0;
  let answers = false;
  let ask = (): void => undefined;
  const asked = new Promise<void>((resolve) => {
    ask = resolve;
  });
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const release = (): void => {
    answers = true;
    open();
  };
  const spy = jest.spyOn(fs, 'stat').mockImplementation(
    new Proxy(stat, {
      apply(target, receiver, args): unknown {
        if (args[0] !== folder) return Reflect.apply(target, receiver, args);
        looks += 1;
        ask();
        return answers
          ? Reflect.apply(target, receiver, args)
          : opened.then(late);
      },
    }),
  );
  try {
    await run({ asked, looks: () => looks, release });
  } finally {
    release();
    await turn();
    spy.mockRestore();
  }
}

function createInApp({ id }: Project): Promise<unknown> {
  const registered = jest
    .mocked(registerIpcHandler)
    .mock.calls.filter(
      ([channel]) => channel === IPC_CHANNELS.workEntriesCreate,
    )
    .at(-1);
  if (!registered) throw new Error('No work-entries:create handler');
  const answer: unknown = Reflect.apply(registered[1], undefined, [
    { sender: { id: 1 } },
    { projectId: id, title: 'Plan' },
  ]);
  return Promise.resolve(answer);
}

function shownInHome(thrown: unknown): unknown {
  return decodeIpcAppError(
    `Error invoking remote method '${IPC_CHANNELS.workEntriesCreate}': ${String(
      toIpcRejection(IPC_CHANNELS.workEntriesCreate, thrown),
    )}`,
  );
}

const TITLE_IN_HOME = {
  legacy: `Error: ${TITLE}`,
  appError: { code: 'external.service_unavailable', copy: { title: TITLE } },
  coworkFolderMissing: undefined,
};

export function registerCoworkCreateFolderLimitSuite(dataRoot: string): void {
  describe('creating a task for a project folder that does not answer (CAN-9905)', () => {
    let serial = 0;
    let projects: Project[] = [];
    let manifestReads = 0;

    async function project(present = true): Promise<Project> {
      serial += 1;
      const id = `cowork-silent-${String(serial)}`;
      const root = join(dataRoot, 'workspaces', id);
      const made = {
        id,
        folder: join(dataRoot, `silent-folder-${String(serial)}`),
        registry: join(root, 'work-entries.json'),
      };
      await mkdir(root, { recursive: true });
      if (present) await mkdir(made.folder);
      projects.push(made);
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map(projects.map((item) => [item.id, 'cowork'])),
        new Map(projects.map((item) => [item.id, item.folder])),
        { completeIndex: true },
      );
      return made;
    }

    function folderOf(id: string): string {
      const found = projects.find((item) => item.id === id);
      if (!found) throw new Error(`Unknown project ${id}`);
      return found.folder;
    }

    function daemonCreate(): (
      target: Project,
      key?: string,
    ) => Promise<unknown> {
      const { createHost } = createDaemonWorkEntryLifecycleHosts({
        dataRoot,
        desktopLifecycle: true,
        isIndexed: () => Promise.resolve(true),
        readManifest: (id) => {
          manifestReads += 1;
          return Promise.resolve({
            authority: 'ok',
            document: { type: 'cowork', externalPath: folderOf(id) },
          });
        },
      });
      const create = createWorkEntryCreateHandler(createHost);
      return ({ id }, key = randomUUID()) =>
        create(
          { workspaceId: id, title: 'Plan' },
          {
            requestId: key,
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:test',
              authorityId: 'daemon-auth',
              interfaceKind: 'desktop',
              grants: ['core.workEntry.write'],
            },
            metadata: { idempotencyKey: key },
            signal: new AbortController().signal,
          },
        );
    }

    function checkInDaemon({ id }: Project): Promise<unknown> {
      return checkCoworkFolderInDaemon(
        {
          dataRoot,
          records: {
            index: {
              read: () =>
                Promise.resolve({
                  authority: 'ok',
                  entries: [{ id, type: 'cowork' }],
                }),
            },
            readManifest: () => Promise.resolve({}),
          },
          normalizer: {
            normalizeWorkspaceConfig: () => ({
              authority: 'ok',
              config: { externalPath: folderOf(id) },
            }),
          },
          organizationProjectsAvailable: () => false,
        } as unknown as DaemonCoworkFolderCheckOptions,
        id,
      );
    }

    async function withDaemonRoute(run: () => Promise<void>): Promise<void> {
      const create = daemonCreate();
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: () =>
            Promise.resolve({
              instruction: (
                _operation: string,
                { workspaceId }: { workspaceId: string },
                { metadata }: { metadata: { idempotencyKey: string } },
              ) =>
                create(
                  { id: workspaceId, folder: '', registry: '' },
                  metadata.idempotencyKey,
                ).catch((error: unknown) => {
                  if (!(error instanceof CanopyOperationError)) throw error;
                  throw new CanopyClientError(
                    CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS[
                      'core.workEntry.create'
                    ].error.parse(error.payload),
                  );
                }),
              signal: new AbortController().signal,
              manifest: {
                has: () => true,
                schemaRevisions: new Map([['core.workEntry.create', 2]]),
              },
            } as unknown as DaemonWorktreeSettingsClient),
          unreachableReason: () => null,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await run();
      } finally {
        unregister();
      }
    }

    const askDaemon = (): jest.SpiedFunction<
      typeof WorkEntryRoute.createWorkEntryOnDaemon
    > =>
      jest.spyOn(WorkEntryRoute, 'createWorkEntryOnDaemon').mockResolvedValue({
        entry: {
          id: 'made',
          title: 'Plan',
          createdAt: '2026-12-30T00:00:00.000Z',
          chatCount: 0,
        },
        reusedExistingEmpty: false,
      });

    const savedTitles = async ({ registry }: Project): Promise<unknown> => {
      const saved = JSON.parse(await readFile(registry, 'utf8')) as {
        entries: { title?: string }[];
      };
      return saved.entries.map(({ title }) => title);
    };

    beforeEach(() => {
      projects = [];
      manifestReads = 0;
      registerWorkEntryHandlers();
    });

    it('the app gives up after 30 seconds, says the folder is not answering, and never asks core-daemon, also not after a late answer', async () => {
      const target = await project();
      const asksDaemon = askDaemon();
      await withStuckFolder(target.folder, ({ asked, release }) =>
        withFakeTimeouts(async () => {
          const create = watch(createInApp(target));
          await asked;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          expect(create.result).toBe('waiting');
          await jest.advanceTimersByTimeAsync(1);
          expect(create.result).toMatchObject(NOT_ANSWERING);
          expect(shownInHome(create.result)).toMatchObject(TITLE_IN_HOME);
          release();
          await turn();
          expect(asksDaemon).not.toHaveBeenCalled();
        }),
      );
    });

    it('core-daemon gives up after 30 seconds and writes nothing, and the same request works once the folder answers', async () => {
      const target = await project();
      const create = daemonCreate();
      const key = randomUUID();
      await withStuckFolder(target.folder, async ({ asked, release }) => {
        await withFakeTimeouts(async () => {
          const first = watch(create(target, key));
          await asked;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          await turn();
          expect(first.result).toBe('waiting');
          await jest.advanceTimersByTimeAsync(1);
          expect(await outcome(first)).toMatchObject(NOT_ANSWERING);
        });
        release();
        await turn();
        await expect(access(target.registry)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await expect(create(target, key)).resolves.toMatchObject({
          reusedExistingEmpty: false,
        });
        expect(await savedTitles(target)).toEqual(['Plan']);
      });
    });

    it('Home gets the same words when core-daemon is the one that gives up', async () => {
      const target = await project();
      await withDaemonRoute(() =>
        withStuckFolder(target.folder, ({ asked }) =>
          withFakeTimeouts(async () => {
            const create = watch(
              WorkEntryRoute.createWorkEntryOnDaemon(target.id, {
                projectId: target.id,
                title: 'Plan',
              }),
            );
            await asked;
            await jest.advanceTimersByTimeAsync(LIMIT_MS);
            expect(shownInHome(await outcome(create))).toMatchObject(
              TITLE_IN_HOME,
            );
          }),
        ),
      );
    });

    it('the app asks core-daemon when the folder answers just before the limit, and leaves no timer behind', async () => {
      const target = await project();
      const asksDaemon = askDaemon();
      await withStuckFolder(target.folder, ({ asked, release }) =>
        withFakeTimeouts(async () => {
          const create = watch(createInApp(target));
          await asked;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          release();
          expect(await outcome(create)).toMatchObject({
            entry: { id: 'made' },
          });
          expect(asksDaemon).toHaveBeenCalledTimes(1);
          expect(jest.getTimerCount()).toBe(0);
        }),
      );
    });

    it('core-daemon creates the task when the folder answers just before the limit', async () => {
      const target = await project();
      const create = daemonCreate();
      await withStuckFolder(target.folder, async ({ asked, release }) => {
        let made: Watched = { result: 'waiting' };
        await withFakeTimeouts(async () => {
          made = watch(create(target));
          await asked;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
        });
        release();
        expect(await outcome(made)).toMatchObject({
          reusedExistingEmpty: false,
        });
        expect(await savedTitles(target)).toEqual(['Plan']);
      });
    });

    it('a folder that is missing is still refused as missing', async () => {
      const target = await project(false);
      const asksDaemon = askDaemon();
      await expect(createInApp(target)).rejects.toMatchObject({
        code: 'cowork_folder_missing',
        workspaceId: target.id,
      });
      expect(asksDaemon).not.toHaveBeenCalled();
      await expect(daemonCreate()(target)).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.workEntry.folderMissing',
        },
      });
    });

    it('other projects get their tasks while one folder is stuck', async () => {
      const target = await project();
      const other = await project();
      const another = await project();
      const create = daemonCreate();
      await withDaemonRoute(() =>
        withStuckFolder(target.folder, async ({ asked, release }) => {
          const stuck = watch(createInApp(target));
          await asked;
          await createInApp(other);
          expect(await savedTitles(other)).toEqual(['Plan']);
          await expect(create(another)).resolves.toMatchObject({
            reusedExistingEmpty: false,
          });
          expect(stuck.result).toBe('waiting');
          release();
          expect(await outcome(stuck)).toHaveProperty('entry');
        }),
      );
    });

    it('a second create waits for the look that is running, and then looks at the folder again', async () => {
      const target = await project(false);
      const asksDaemon = askDaemon();
      await withStuckFolder(target.folder, ({ asked, looks, release }) =>
        withFakeTimeouts(async () => {
          const first = watch(createInApp(target));
          await asked;
          await jest.advanceTimersByTimeAsync(10_000);
          const second = watch(createInApp(target));
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 10_000);
          expect(first.result).toMatchObject({ payload: { message: TITLE } });
          expect(second.result).toBe('waiting');
          expect(looks()).toBe(1);

          await mkdir(target.folder);
          release();
          expect(await outcome(second)).toMatchObject({
            entry: { id: 'made' },
          });
          expect(looks()).toBe(2);
          expect(asksDaemon).toHaveBeenCalledTimes(1);
        }),
      );
    });

    it('a second create gives up after its own 30 seconds, without a look of its own', async () => {
      const target = await project();
      askDaemon();
      await withStuckFolder(target.folder, ({ asked, looks }) =>
        withFakeTimeouts(async () => {
          void watch(createInApp(target));
          await asked;
          await jest.advanceTimersByTimeAsync(10_000);
          const second = watch(createInApp(target));
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          expect(second.result).toBe('waiting');
          await jest.advanceTimersByTimeAsync(1);
          expect(second.result).toMatchObject({ payload: { message: TITLE } });
          expect(looks()).toBe(1);
        }),
      );
    });

    it('a create in core-daemon waits for a folder check that never answers, and then looks at the folder again', async () => {
      const target = await project();
      const create = daemonCreate();
      await withStuckFolder(
        target.folder,
        async ({ asked, looks, release }) => {
          const check = watch(checkInDaemon(target));
          await asked;
          const made = watch(create(target));
          await until(() => manifestReads === 2);
          await turn();
          expect(looks()).toBe(1);
          expect([check.result, made.result]).toEqual(['waiting', 'waiting']);

          release();
          expect(await outcome(check)).toMatchObject({ status: 'present' });
          expect(await outcome(made)).toMatchObject({
            reusedExistingEmpty: false,
          });
          expect(looks()).toBe(2);
        },
      );
    });
  });
}
