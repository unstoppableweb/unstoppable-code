import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import {
  BOT_GRANTS,
  BotIdSchema,
  type CanopyCallerDescriptor,
  type BotRecord,
  type BotResult,
} from '@canopy/protocol/canopy-core';
import {
  createBotRegistryStore,
  readBotRegistryLoadState,
  type BotRegistryStore,
} from '../../bots/registry-store';
import { createBotArchiveService } from '../../bots/archive';
import { createBotDeletionService } from '../../bots/deletion';
import { createBotMonitorStore } from '../../bots/monitor-store';
import { createBotMonitorService } from '../../bots/monitors';
import { createBotVisibility } from '../../bots/visibility';
import type { CoreBotsHost } from '../core-bots-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { createDesktopRuntime } from '../desktop-runtime';

const PROJECT_ID = 'workspace-one';

interface ExperimentState {
  enabled: boolean;
}

interface BotsFixture {
  readonly host: CoreBotsHost;
  readonly experiment: ExperimentState;
  readonly writeCount: () => number;
  readonly diskChanges: () => { renames: number; unlinks: number };
  readonly failNextRead: (code: string) => void;
  readonly latestStore: () => BotRegistryStore;
  readonly createHost: () => CoreBotsHost;
}

interface InitialDisk {
  readonly contents: string;
  readonly temporaryFiles: readonly string[];
}

// Another process left this temporary file; a writer load removes it.
const ABANDONED_TEMPORARY_FILE =
  '.bots.json.1.00000000-0000-0000-0000-000000000000.tmp';

function caller(
  grants: CanopyCallerDescriptor['grants'],
): CanopyCallerDescriptor {
  return {
    principalId: 'desktop-main-bots-test',
    clientInstanceId: 'desktop-main-bots-test',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants,
  };
}

function meta(idempotencyKey: string): { idempotencyKey: string } {
  return { idempotencyKey };
}

function createFixture(
  experiment: ExperimentState,
  initialDisk?: InitialDisk,
): BotsFixture {
  let persisted: string | undefined = initialDisk?.contents;
  let temporaryFiles: string[] = [...(initialDisk?.temporaryFiles ?? [])];
  let failedReadCode: string | undefined;
  let latest: BotRegistryStore | undefined;
  let writes = 0;
  let renames = 0;
  let unlinks = 0;
  let timestamp = 0;
  const projectExists = (projectId: string): Promise<boolean> =>
    Promise.resolve(projectId === PROJECT_ID);
  const createHost = (): CoreBotsHost => {
    const store = createBotRegistryStore({
      filePath: '/scratch/bots.json',
      now: (): Date => new Date(Date.UTC(2026, 10, 14, 0, 0, timestamp++)),
      isEnabled: (): boolean => experiment.enabled,
      projectExists,
      log: (): void => undefined,
      fileSystem: {
        readFile: (): Promise<string> => {
          if (failedReadCode !== undefined) {
            const readError: Error & { code: string } = Object.assign(
              new Error('A transient read failure.'),
              { code: failedReadCode },
            );
            failedReadCode = undefined;
            return Promise.reject(readError);
          }
          if (persisted !== undefined) return Promise.resolve(persisted);
          const missingFileError: Error & { code: string } = Object.assign(
            new Error('The isolated registry starts empty.'),
            { code: 'ENOENT' },
          );
          return Promise.reject(missingFileError);
        },
        rename: (): Promise<void> => {
          renames += 1;
          persisted = undefined;
          return Promise.resolve();
        },
        readdir: (): Promise<string[]> => Promise.resolve([...temporaryFiles]),
        unlink: (filePath: string): Promise<void> => {
          unlinks += 1;
          temporaryFiles = temporaryFiles.filter(
            (name) => !filePath.endsWith(`/${name}`),
          );
          return Promise.resolve();
        },
      },
      writeAtomically: (...[, contents]: [string, string]): Promise<void> => {
        persisted = contents;
        writes += 1;
        return Promise.resolve();
      },
    });
    latest = store;
    const visibility = createBotVisibility({
      store,
      isEnabled: (): boolean => experiment.enabled,
      projectExists,
    });
    // BOTS-27: `core.bots.delete` runs the delete owner. These Bots have no
    // activity, Tasks or schedules, so a delete archives, then tombstones.
    const archive = createBotArchiveService({
      store,
      isEnabled: (): boolean => experiment.enabled,
      log: (): void => undefined,
      beginStops: () => [],
    });
    const deletion = createBotDeletionService({
      store,
      archive,
      isEnabled: (): boolean => experiment.enabled,
      log: (): void => undefined,
      hasRunningTurns: () => Promise.resolve(false),
      listTasks: () => Promise.resolve([]),
      archiveTask: () => Promise.resolve(),
      tombstone: (botId, revision) =>
        store.delete(botId, revision, {
          scope: 'd'.repeat(64),
          fingerprint: String(revision).padStart(64, '0'),
        }),
      markSchedulesDeleted: () => Promise.resolve([]),
      clearSchedulesDeletedReason: () => Promise.resolve(),
      countArchivedEntries: () => Promise.resolve(0),
      retentionDays: () => Promise.resolve(30),
      removeBotFiles: () => Promise.resolve(),
    });
    return { store, visibility, postCreate: [], archive, deletion };
  };
  return {
    host: createHost(),
    experiment,
    writeCount: (): number => writes,
    diskChanges: (): { renames: number; unlinks: number } => ({
      renames,
      unlinks,
    }),
    failNextRead: (code: string): void => {
      failedReadCode = code;
    },
    latestStore: (): BotRegistryStore => {
      if (latest === undefined) throw new Error('No Bot registry store yet.');
      return latest;
    },
    createHost,
  };
}

describe('core.bots on the desktop dispatcher (BOTS-02)', () => {
  it('accepts exactly the Bot IDs that chat-targets accepts', (): void => {
    const ulid = '01jcrb6qz2v0m4n8t9xyz5abcd';
    const samples = [
      APP_ADVISOR_BOT_ID,
      `bot_${ulid}`,
      `bot_${ulid.toUpperCase()}`,
      `bot_${ulid.slice(1)}`,
      `bot_${ulid}0`,
      `bot_${ulid.slice(0, 25)}i`,
      `bot--${ulid}`,
      'app-advisor',
      'bot_',
      '',
    ];
    for (const sample of samples)
      expect([sample, BotIdSchema.safeParse(sample).success]).toEqual([
        sample,
        isBotId(sample),
      ]);
  });

  it('uses Bot visibility when the experiment is off and refuses writes', async (): Promise<void> => {
    const experiment: ExperimentState = { enabled: true };
    const fixture = createFixture(experiment);
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    const reader = caller([BOT_GRANTS.read]);
    const writer = caller([BOT_GRANTS.write]);
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    try {
      await expect(
        runtime.query('core.bots.list', {}, { caller: caller([]) }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction(
          'core.bots.create',
          { name: 'Denied', _meta: meta('denied-create') },
          { caller: reader, metadata: meta('denied-create') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.query('core.bots.list', {}, { caller: writer }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(fixture.writeCount()).toBe(0);

      const createBeforeOffMetadata = meta('create-before-off');
      const createBeforeOffParams = {
        name: 'Hidden Bot',
        _meta: createBeforeOffMetadata,
      };
      const created = await runtime.instruction(
        'core.bots.create',
        createBeforeOffParams,
        { caller: both, metadata: createBeforeOffMetadata },
      );
      fixture.experiment.enabled = false;

      await expect(
        runtime.instruction('core.bots.create', createBeforeOffParams, {
          caller: both,
          metadata: createBeforeOffMetadata,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          code: 'core.bots.unavailable',
        },
      });

      const list = await runtime.query(
        'core.bots.list',
        {},
        { caller: reader },
      );
      expect(list.bots.map((bot) => bot.botId)).toEqual([APP_ADVISOR_BOT_ID]);
      await expect(
        runtime.query(
          'core.bots.get',
          { botId: APP_ADVISOR_BOT_ID },
          { caller: reader },
        ),
      ).resolves.toMatchObject({ bot: { botId: APP_ADVISOR_BOT_ID } });
      await expect(
        runtime.query(
          'core.bots.get',
          { botId: created.bot.botId },
          { caller: reader },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.bots.notFound',
          details: { reason: 'unknown_bot' },
        },
      });
      await expect(
        runtime.instruction(
          'core.bots.create',
          { name: 'Unavailable', _meta: meta('create-while-off') },
          { caller: both, metadata: meta('create-while-off') },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          code: 'core.bots.unavailable',
          details: { reason: 'experiment_off' },
        },
      });
      expect(fixture.writeCount()).toBe(1);
    } finally {
      await runtime.shutdown();
    }
  });

  it('replays the original create result after a restart and a rename', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const createMetadata = meta('restart-create');
    const createParams = {
      name: 'Before restart rename',
      _meta: createMetadata,
    };
    const firstRuntime = createDesktopRuntime({ botsHost: fixture.host });
    let created: BotResult;
    try {
      created = await firstRuntime.instruction(
        'core.bots.create',
        createParams,
        { caller: both, metadata: createMetadata },
      );
    } finally {
      await firstRuntime.shutdown();
    }

    const updateMetadata = meta('restart-update');
    const secondRuntime = createDesktopRuntime({
      botsHost: fixture.createHost(),
    });
    try {
      await secondRuntime.instruction(
        'core.bots.update',
        {
          botId: created.bot.botId,
          expectedRevision: created.bot.revision,
          patch: { name: 'After restart rename' },
          _meta: updateMetadata,
        },
        { caller: both, metadata: updateMetadata },
      );
    } finally {
      await secondRuntime.shutdown();
    }

    const restartedRuntime = createDesktopRuntime({
      botsHost: fixture.createHost(),
    });
    try {
      await expect(
        restartedRuntime.instruction('core.bots.create', createParams, {
          caller: both,
          metadata: createMetadata,
        }),
      ).resolves.toEqual(created);
      const list = await restartedRuntime.query(
        'core.bots.list',
        {},
        { caller: caller([BOT_GRANTS.read]) },
      );
      expect(list.bots.map((bot) => bot.botId)).toEqual([
        APP_ADVISOR_BOT_ID,
        created.bot.botId,
      ]);
      expect(fixture.writeCount()).toBe(2);
    } finally {
      await restartedRuntime.shutdown();
    }
  });

  it('runs ordered post-create steps on both creation and keyed replay', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const steps: string[] = [];
    const host: CoreBotsHost = {
      ...fixture.host,
      postCreate: [
        async (bot): Promise<void> => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          steps.push(`home:${bot.botId}`);
        },
        (bot): Promise<void> => {
          steps.push(`primary:${bot.botId}`);
          return Promise.resolve();
        },
      ],
    };
    const runtime = createDesktopRuntime({ botsHost: host });
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const createMetadata = meta('create-post-create-replay');
    const createParams = { name: 'Post-create Bot', _meta: createMetadata };
    try {
      const created = await runtime.instruction(
        'core.bots.create',
        createParams,
        { caller: both, metadata: createMetadata },
      );
      const replay = await runtime.instruction(
        'core.bots.create',
        createParams,
        { caller: both, metadata: createMetadata },
      );

      expect(replay).toEqual(created);
      expect(steps).toEqual([
        `home:${created.bot.botId}`,
        `primary:${created.bot.botId}`,
        `home:${created.bot.botId}`,
        `primary:${created.bot.botId}`,
      ]);
      expect(fixture.writeCount()).toBe(1);
    } finally {
      await runtime.shutdown();
    }
  });

  it('maps post-create failures to same-key retry and reruns the failed step', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    let shouldFail = true;
    let attempts = 0;
    const host: CoreBotsHost = {
      ...fixture.host,
      postCreate: [
        (): Promise<void> => {
          attempts += 1;
          return shouldFail
            ? Promise.reject(new Error('private scaffold failure'))
            : Promise.resolve();
        },
      ],
    };
    const runtime = createDesktopRuntime({ botsHost: host });
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const createMetadata = meta('create-post-create-failure');
    const createParams = {
      name: 'Retry Post-create Bot',
      _meta: createMetadata,
    };
    try {
      await expect(
        runtime.instruction('core.bots.create', createParams, {
          caller: both,
          metadata: createMetadata,
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(fixture.writeCount()).toBe(1);
      const committed = (await fixture.host.visibility.readVisibleBots()).find(
        (bot) => bot.name === 'Retry Post-create Bot',
      );
      if (!committed) throw new Error('Expected the durable Bot record.');

      shouldFail = false;
      const replay = await runtime.instruction(
        'core.bots.create',
        createParams,
        { caller: both, metadata: createMetadata },
      );

      expect(replay.bot).toEqual(committed);
      expect(attempts).toBe(2);
      expect(fixture.writeCount()).toBe(1);
    } finally {
      await runtime.shutdown();
    }
  });

  it('does not run post-create steps for update, pins, or delete', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    let postCreateCalls = 0;
    const host: CoreBotsHost = {
      ...fixture.host,
      postCreate: [
        (): Promise<void> => {
          postCreateCalls += 1;
          return Promise.resolve();
        },
      ],
    };
    const runtime = createDesktopRuntime({ botsHost: host });
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    try {
      const created = await runtime.instruction(
        'core.bots.create',
        { name: 'Only Create Runs Setup', _meta: meta('only-create-setup') },
        { caller: both, metadata: meta('only-create-setup') },
      );
      const updated = await runtime.instruction(
        'core.bots.update',
        {
          botId: created.bot.botId,
          expectedRevision: created.bot.revision,
          patch: { description: 'Updated.' },
          _meta: meta('update-no-setup'),
        },
        { caller: both, metadata: meta('update-no-setup') },
      );
      const pins = await runtime.instruction(
        'core.bots.pins.set',
        {
          botId: created.bot.botId,
          expectedRevision: updated.bot.revision,
          projectIds: [],
          _meta: meta('pins-no-setup'),
        },
        { caller: both, metadata: meta('pins-no-setup') },
      );
      await runtime.instruction(
        'core.bots.delete',
        {
          botId: created.bot.botId,
          expectedRevision: pins.bot.revision,
          _meta: meta('delete-no-setup'),
        },
        { caller: both, metadata: meta('delete-no-setup') },
      );

      expect(postCreateCalls).toBe(1);
    } finally {
      await runtime.shutdown();
    }
  });

  it('serves CRUD and pins, fences revisions, and replays operation receipts', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    const reader = caller([BOT_GRANTS.read]);
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const createMetadata = meta('create-review-bot');
    const updateMetadata = meta('update-review-bot');
    const pinsMetadata = meta('pins-review-bot');
    const deleteMetadata = meta('delete-review-bot');
    try {
      const initial = await runtime.query(
        'core.bots.list',
        {},
        { caller: reader },
      );
      const defaultBot = initial.bots[0];
      expect(defaultBot?.botId).toBe(APP_ADVISOR_BOT_ID);

      const createParams = {
        name: 'Review Bot',
        pins: [PROJECT_ID],
        _meta: createMetadata,
      };
      const created = await runtime.instruction(
        'core.bots.create',
        createParams,
        { caller: both, metadata: createMetadata },
      );
      const retryCreateMetadata = {
        ...createMetadata,
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      };
      const createReplay = await runtime.instruction(
        'core.bots.create',
        { ...createParams, _meta: retryCreateMetadata },
        { caller: both, metadata: retryCreateMetadata },
      );
      expect(createReplay).toEqual(created);
      expect(created.bot.pins.map((pin) => pin.projectId)).toEqual([
        PROJECT_ID,
      ]);
      expect(fixture.writeCount()).toBe(1);
      await expect(
        runtime.instruction(
          'core.bots.create',
          { name: 'Changed Params', pins: [PROJECT_ID], _meta: createMetadata },
          { caller: both, metadata: createMetadata },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });

      const updateParams = {
        botId: created.bot.botId,
        expectedRevision: created.bot.revision,
        patch: { name: 'Review Bot 2' },
        _meta: updateMetadata,
      };
      const updated = await runtime.instruction(
        'core.bots.update',
        updateParams,
        { caller: both, metadata: updateMetadata },
      );
      const updateReplay = await runtime.instruction(
        'core.bots.update',
        updateParams,
        { caller: both, metadata: updateMetadata },
      );
      expect(updateReplay).toEqual(updated);
      expect(updated.bot.revision).toBe(2);
      expect(fixture.writeCount()).toBe(2);
      await expect(
        runtime.instruction(
          'core.bots.update',
          {
            ...updateParams,
            patch: { pinnedToTop: true },
          },
          { caller: both, metadata: updateMetadata },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
      await expect(
        runtime.instruction(
          'core.bots.update',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            patch: { pinnedToTop: true },
            _meta: meta('stale-revision'),
          },
          { caller: both, metadata: meta('stale-revision') },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'conflict',
          code: 'core.bots.revisionConflict',
          details: { reason: 'revision_conflict' },
        },
      });
      expect(fixture.writeCount()).toBe(2);

      await expect(
        runtime.instruction(
          'core.bots.create',
          { name: 'Review Bot 2', _meta: meta('duplicate-name') },
          { caller: both, metadata: meta('duplicate-name') },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'already_exists',
          code: 'core.bots.nameConflict',
          details: { reason: 'name_conflict' },
        },
      });
      await expect(
        runtime.instruction(
          'core.bots.pins.set',
          {
            botId: created.bot.botId,
            expectedRevision: updated.bot.revision,
            projectIds: ['missing-project'],
            _meta: meta('unknown-project'),
          },
          { caller: both, metadata: meta('unknown-project') },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          code: 'core.bots.unknownProject',
          details: { reason: 'unknown_project' },
        },
      });

      const pinsSet = await runtime.instruction(
        'core.bots.pins.set',
        {
          botId: created.bot.botId,
          expectedRevision: updated.bot.revision,
          projectIds: [],
          _meta: pinsMetadata,
        },
        { caller: both, metadata: pinsMetadata },
      );
      expect(pinsSet.bot.revision).toBe(3);
      expect(pinsSet.bot.pins).toEqual([]);
      expect(fixture.writeCount()).toBe(3);
      await expect(
        runtime.instruction('core.bots.update', updateParams, {
          caller: both,
          metadata: updateMetadata,
        }),
      ).resolves.toEqual(updated);

      const protectedDeleteRevision = defaultBot?.revision ?? 0;
      await expect(
        runtime.instruction(
          'core.bots.delete',
          {
            botId: APP_ADVISOR_BOT_ID,
            expectedRevision: protectedDeleteRevision,
            _meta: meta('protected-delete'),
          },
          { caller: both, metadata: meta('protected-delete') },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.bots.defaultBotProtected',
          details: { reason: 'default_bot_protected' },
        },
      });

      const deleteParams = {
        botId: created.bot.botId,
        expectedRevision: pinsSet.bot.revision,
        _meta: deleteMetadata,
      };
      const deleted = await runtime.instruction(
        'core.bots.delete',
        deleteParams,
        { caller: both, metadata: deleteMetadata },
      );
      expect(deleted.bot.deletedAt).not.toBeNull();
      // Archiving, archived, then the tombstone.
      expect(fixture.writeCount()).toBe(6);
      await expect(
        runtime.query(
          'core.bots.get',
          { botId: created.bot.botId },
          { caller: reader },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', code: 'core.bots.notFound' },
      });
      const finalList = await runtime.query(
        'core.bots.list',
        {},
        { caller: reader },
      );
      expect(finalList.bots.map((bot) => bot.botId)).toEqual([
        APP_ADVISOR_BOT_ID,
      ]);
      await expect(
        runtime.instruction('core.bots.delete', deleteParams, {
          caller: both,
          metadata: deleteMetadata,
        }),
      ).resolves.toEqual(deleted);
    } finally {
      await runtime.shutdown();
    }
  });

  it.each([
    ['core.bots.list', {}],
    ['core.bots.get', { botId: APP_ADVISOR_BOT_ID }],
  ] as const)(
    '%s reads a corrupt registry without changing the disk; the next write recovers',
    async (operation, params): Promise<void> => {
      const fixture = createFixture(
        { enabled: true },
        {
          contents: '{not json',
          temporaryFiles: [ABANDONED_TEMPORARY_FILE],
        },
      );
      const runtime = createDesktopRuntime({ botsHost: fixture.host });
      const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
      try {
        const result: unknown = await runtime.query(operation, params, {
          caller: caller([BOT_GRANTS.read]),
        });
        expect(result).toMatchObject(
          operation === 'core.bots.list'
            ? { bots: [{ botId: APP_ADVISOR_BOT_ID }] }
            : { bot: { botId: APP_ADVISOR_BOT_ID } },
        );
        expect(fixture.diskChanges()).toEqual({ renames: 0, unlinks: 0 });
        expect(fixture.writeCount()).toBe(0);

        const createMetadata = meta(`recover-after-${operation}`);
        await runtime.instruction(
          'core.bots.create',
          { name: 'Recovered Bot', _meta: createMetadata },
          { caller: both, metadata: createMetadata },
        );
        expect(fixture.diskChanges()).toEqual({ renames: 1, unlinks: 1 });
        expect(fixture.writeCount()).toBe(1);
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it.each([
    ['a saved registry', 'saved', 'loaded'],
    ['a missing registry', 'missing', 'healthy-absent'],
    ['a newer registry', 'newer', 'unsupported'],
  ] as const)(
    'reports %s as %s after a failed writer load and a successful read',
    async (_label, disk, expectedStatus): Promise<void> => {
      const fixture = createFixture(
        { enabled: true },
        disk === 'newer'
          ? { contents: '{"version": 999}', temporaryFiles: [] }
          : undefined,
      );
      const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
      if (disk === 'saved') {
        const seedRuntime = createDesktopRuntime({ botsHost: fixture.host });
        const createMetadata = meta('seed-before-transient-read');
        try {
          await seedRuntime.instruction(
            'core.bots.create',
            { name: 'Saved Bot', _meta: createMetadata },
            { caller: both, metadata: createMetadata },
          );
        } finally {
          await seedRuntime.shutdown();
        }
      }
      const runtime = createDesktopRuntime({
        botsHost: fixture.createHost(),
      });
      const store = fixture.latestStore();
      try {
        // A writer load (the memory policy's load-state read) hits a
        // transient non-ENOENT error and leaves the registry for a retry.
        fixture.failNextRead('EIO');
        await expect(
          readBotRegistryLoadState(store, APP_ADVISOR_BOT_ID),
        ).resolves.toEqual({ status: 'unreadable', record: null });

        // A read-only load (core.bots.list) then reads the file.
        await runtime.query(
          'core.bots.list',
          {},
          { caller: caller([BOT_GRANTS.read]) },
        );

        const read = await readBotRegistryLoadState(store, APP_ADVISOR_BOT_ID);
        expect(read.status).toBe(expectedStatus);
        expect(read.record?.botId).toBe(
          expectedStatus === 'unsupported' ? undefined : APP_ADVISOR_BOT_ID,
        );
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it('maps unknown host failures to a content-free storage failure', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const brokenHost: CoreBotsHost = {
      store: fixture.host.store,
      visibility: {
        ...fixture.host.visibility,
        readVisibleBots: (): Promise<BotRecord[]> =>
          Promise.reject(new Error('private registry path')),
      },
      postCreate: fixture.host.postCreate,
    };
    const runtime = createDesktopRuntime({ botsHost: brokenHost });
    try {
      await expect(
        runtime.query(
          'core.bots.list',
          {},
          { caller: caller([BOT_GRANTS.read]) },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          message: 'The Bots registry could not be read or updated.',
          details: { reason: 'storage_failed' },
        },
      });
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('core.bots.placement.* on the desktop dispatcher (BOTS-08)', () => {
  it('needs core.bots.placement.write, and that grant reaches only placement', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    const generic = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const placement = caller([BOT_GRANTS.read, BOT_GRANTS.placementWrite]);
    try {
      const created = await runtime.instruction(
        'core.bots.create',
        { name: 'Release', _meta: meta('grant-create') },
        { caller: generic, metadata: meta('grant-create') },
      );
      const writes = fixture.writeCount();
      await expect(
        runtime.instruction(
          'core.bots.placement.update',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            patch: { pinnedToTop: true },
            _meta: meta('grant-denied-update'),
          },
          { caller: generic, metadata: meta('grant-denied-update') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction(
          'core.bots.placement.pins.set',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            projectIds: [PROJECT_ID],
            _meta: meta('grant-denied-pins'),
          },
          { caller: generic, metadata: meta('grant-denied-pins') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      // The placement grant reaches none of the generic registry writes.
      await expect(
        runtime.instruction(
          'core.bots.update',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            patch: { name: 'Renamed' },
            _meta: meta('placement-generic-update'),
          },
          { caller: placement, metadata: meta('placement-generic-update') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction(
          'core.bots.pins.set',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            projectIds: [PROJECT_ID],
            _meta: meta('placement-generic-pins'),
          },
          { caller: placement, metadata: meta('placement-generic-pins') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        runtime.instruction(
          'core.bots.delete',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            _meta: meta('placement-generic-delete'),
          },
          { caller: placement, metadata: meta('placement-generic-delete') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      // A placement patch cannot name an identity field.
      await expect(
        runtime.instruction(
          'core.bots.placement.update',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            patch: { name: 'Renamed' },
            _meta: meta('placement-identity'),
          } as never,
          { caller: placement, metadata: meta('placement-identity') },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      expect(fixture.writeCount()).toBe(writes);
    } finally {
      await runtime.shutdown();
    }
  });

  it('persists Pin to top, Hide from sidebar and pins, and each round-trips after a restart', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    const generic = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const placement = caller([BOT_GRANTS.read, BOT_GRANTS.placementWrite]);
    try {
      const created = await runtime.instruction(
        'core.bots.create',
        { name: 'Triage', _meta: meta('round-create') },
        { caller: generic, metadata: meta('round-create') },
      );
      const primaryChatId = created.bot.primaryChatId;
      const seated = await runtime.instruction(
        'core.bots.placement.update',
        {
          botId: created.bot.botId,
          expectedRevision: created.bot.revision,
          patch: { pinnedToTop: true },
          _meta: meta('round-seat'),
        },
        { caller: placement, metadata: meta('round-seat') },
      );
      expect(seated.bot).toMatchObject({
        pinnedToTop: true,
        showInSidebar: true,
        revision: created.bot.revision + 1,
      });
      // Hide from sidebar hides the row only: the Bot and its Primary chat stay.
      const hidden = await runtime.instruction(
        'core.bots.placement.update',
        {
          botId: created.bot.botId,
          expectedRevision: seated.bot.revision,
          patch: { showInSidebar: false },
          _meta: meta('round-hide'),
        },
        { caller: placement, metadata: meta('round-hide') },
      );
      expect(hidden.bot).toMatchObject({
        showInSidebar: false,
        deletedAt: null,
        primaryChatId,
        name: 'Triage',
      });
      const pinned = await runtime.instruction(
        'core.bots.placement.pins.set',
        {
          botId: created.bot.botId,
          expectedRevision: hidden.bot.revision,
          projectIds: [PROJECT_ID],
          _meta: meta('round-pins'),
        },
        { caller: placement, metadata: meta('round-pins') },
      );
      expect(pinned.bot.pins.map((pin) => pin.projectId)).toEqual([PROJECT_ID]);
      // A stale revision is refused and writes nothing.
      const writes = fixture.writeCount();
      await expect(
        runtime.instruction(
          'core.bots.placement.update',
          {
            botId: created.bot.botId,
            expectedRevision: hidden.bot.revision,
            patch: { showInSidebar: true },
            _meta: meta('round-stale'),
          },
          { caller: placement, metadata: meta('round-stale') },
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'revision_conflict' } },
      });
      // The same key replays the first outcome without a second write.
      const replay = await runtime.instruction(
        'core.bots.placement.pins.set',
        {
          botId: created.bot.botId,
          expectedRevision: hidden.bot.revision,
          projectIds: [PROJECT_ID],
          _meta: meta('round-pins'),
        },
        { caller: placement, metadata: meta('round-pins') },
      );
      expect(replay.bot.revision).toBe(pinned.bot.revision);
      expect(fixture.writeCount()).toBe(writes);
    } finally {
      await runtime.shutdown();
    }

    const restarted = createDesktopRuntime({ botsHost: fixture.createHost() });
    try {
      const list = await restarted.query(
        'core.bots.list',
        {},
        { caller: caller([BOT_GRANTS.read]) },
      );
      const stored = list.bots.find((bot) => bot.name === 'Triage');
      expect(stored).toMatchObject({
        pinnedToTop: true,
        showInSidebar: false,
        deletedAt: null,
      });
      expect(stored?.pins.map((pin) => pin.projectId)).toEqual([PROJECT_ID]);
    } finally {
      await restarted.shutdown();
    }
  });

  it('keeps one idempotency key from replaying across operations', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    const all = caller([
      BOT_GRANTS.read,
      BOT_GRANTS.write,
      BOT_GRANTS.placementWrite,
    ]);
    try {
      const created = await runtime.instruction(
        'core.bots.create',
        { name: 'Scoped', _meta: meta('scoped-create') },
        { caller: all, metadata: meta('scoped-create') },
      );
      const generic = await runtime.instruction(
        'core.bots.update',
        {
          botId: created.bot.botId,
          expectedRevision: created.bot.revision,
          patch: { pinnedToTop: true },
          _meta: meta('shared-key'),
        },
        { caller: all, metadata: meta('shared-key') },
      );
      // The same key and parameters on the placement operation are a new
      // write, refused as stale, never the generic update's replay.
      await expect(
        runtime.instruction(
          'core.bots.placement.update',
          {
            botId: created.bot.botId,
            expectedRevision: created.bot.revision,
            patch: { pinnedToTop: true },
            _meta: meta('shared-key'),
          },
          { caller: all, metadata: meta('shared-key') },
        ),
      ).rejects.toMatchObject({
        payload: { details: { reason: 'revision_conflict' } },
      });
      expect(generic.bot.pinnedToTop).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it('refuses placement writes while Bots are off', async (): Promise<void> => {
    const fixture = createFixture({ enabled: false });
    const runtime = createDesktopRuntime({ botsHost: fixture.host });
    try {
      await expect(
        runtime.instruction(
          'core.bots.placement.update',
          {
            botId: APP_ADVISOR_BOT_ID,
            expectedRevision: 0,
            patch: { showInSidebar: false },
            _meta: meta('off-hide'),
          },
          {
            caller: caller([BOT_GRANTS.placementWrite]),
            metadata: meta('off-hide'),
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: { reason: 'experiment_off' },
        },
      });
      expect(fixture.writeCount()).toBe(0);
    } finally {
      await runtime.shutdown();
    }
  });
});

describe('core.bots.monitors.* on the desktop dispatcher (BOTS-21)', () => {
  it('lists and stops monitors of live Bots only; an archived Bot is unknown', async (): Promise<void> => {
    const fixture = createFixture({ enabled: true });
    const stored: { botId: string; projectId: string; taskId: string }[] = [];
    const stops: string[] = [];
    const monitors: NonNullable<CoreBotsHost['monitors']> = {
      list: (botId) =>
        Promise.resolve(
          stored
            .filter((record) => record.botId === botId)
            .map((record) => ({
              botId: BotIdSchema.parse(record.botId),
              projectId: record.projectId,
              taskId: record.taskId,
              title: 'Fix the build',
              startedBy: 'creation' as const,
              startedAt: '2026-11-14T00:00:00.000Z',
            })),
        ),
      stop: (input) => {
        stops.push(input.botId);
        return Promise.resolve({ state: 'stopped' as const });
      },
    };
    const runtime = createDesktopRuntime({
      botsHost: { ...fixture.host, monitors, isEnabled: () => true },
    });
    const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
    const stopper = caller([BOT_GRANTS.monitorsWrite]);
    const stopParams = (
      botId: string,
    ): { botId: string; projectId: string; taskId: string } => ({
      botId,
      projectId: PROJECT_ID,
      taskId: 'task-one',
    });
    try {
      const createMetadata = meta('create-monitoring-bot');
      const { bot } = await runtime.instruction(
        'core.bots.create',
        { name: 'Monitoring Bot', _meta: createMetadata },
        { caller: both, metadata: createMetadata },
      );
      stored.push({
        botId: bot.botId,
        projectId: PROJECT_ID,
        taskId: 'task-one',
      });
      const listed = async (): Promise<string[]> =>
        (
          await runtime.query('core.bots.monitors.list', {}, { caller: both })
        ).monitors.map((monitor) => monitor.botId);

      expect(await listed()).toEqual([bot.botId]);

      // Archiving still stops the Bot's own activity, as admission allows.
      await fixture
        .latestStore()
        .setArchiveState(bot.botId, 'active', 'archiving');
      expect(await listed()).toEqual([bot.botId]);

      await fixture
        .latestStore()
        .setArchiveState(bot.botId, 'archiving', 'archived');
      expect(await listed()).toEqual([]);
      await expect(
        runtime.instruction('core.bots.monitors.stop', stopParams(bot.botId), {
          caller: stopper,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'not_found', code: 'core.bots.notFound' },
      });
      expect(stops).toEqual([]);

      await fixture
        .latestStore()
        .setArchiveState(bot.botId, 'archived', 'active');
      expect(await listed()).toEqual([bot.botId]);
      await expect(
        runtime.instruction('core.bots.monitors.stop', stopParams(bot.botId), {
          caller: stopper,
        }),
      ).resolves.toEqual({ state: 'stopped' });
      expect(stops).toEqual([bot.botId]);
    } finally {
      await runtime.shutdown();
    }
  });

  it('fails closed when the monitor store cannot be read, never as no monitors', async (): Promise<void> => {
    const unreadable = [
      (): Promise<string> =>
        Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })),
      (): Promise<string> =>
        Promise.resolve(JSON.stringify({ version: 999, monitors: [] })),
    ];
    for (const readFile of unreadable) {
      const fixture = createFixture({ enabled: true });
      const monitors = createBotMonitorService({
        store: createBotMonitorStore({
          filePath: '/never/bot-monitors.json',
          now: () => new Date('2026-11-30T00:00:00.000Z'),
          isEnabled: () => true,
          log: () => undefined,
          readFile,
        }),
        isEnabled: () => true,
        readLivePrimary: () => Promise.resolve(null),
        sameProject: (a, b) => a === b,
        deliver: () => Promise.resolve(),
        schedule: () => ({ cancel: (): void => undefined }),
        log: () => undefined,
      });
      const runtime = createDesktopRuntime({
        botsHost: { ...fixture.host, monitors, isEnabled: () => true },
      });
      const both = caller([BOT_GRANTS.read, BOT_GRANTS.write]);
      const storageFailed = {
        payload: {
          kind: 'unavailable',
          code: 'core.bots.storageFailed',
          details: { reason: 'storage_failed' },
        },
      };
      try {
        const createMetadata = meta('create-unreadable-monitors-bot');
        const { bot } = await runtime.instruction(
          'core.bots.create',
          { name: 'Unreadable monitors', _meta: createMetadata },
          { caller: both, metadata: createMetadata },
        );
        await expect(
          runtime.query('core.bots.monitors.list', {}, { caller: both }),
        ).rejects.toMatchObject(storageFailed);
        // Stop cannot say "not monitoring" about a store it could not read.
        await expect(
          runtime.instruction(
            'core.bots.monitors.stop',
            { botId: bot.botId, projectId: PROJECT_ID, taskId: 'task-one' },
            { caller: caller([BOT_GRANTS.monitorsWrite]) },
          ),
        ).rejects.toMatchObject(storageFailed);
      } finally {
        await runtime.shutdown();
      }
    }
  });
});
