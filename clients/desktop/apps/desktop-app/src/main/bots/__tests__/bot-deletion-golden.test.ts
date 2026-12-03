/**
 * Golden (CAN-7421, BOTS-27): the one owner of deleting a custom Bot,
 * restoring it with one of its archived entries, and purging it.
 *
 * A Bot's deletion state changes only through `bots/deletion`, in an order a
 * failure or a refusal can leave and come back to cleanly:
 * - delete: running turns refuse; archive; Tasks into the archive;
 *   tombstone; then the "was deleted" reason on its schedules. A failure
 *   after any step leaves the Bot active or archived with no deleted reason,
 *   and a retry finishes the delete.
 * - restore: the archived entry is read (exists, within retention) before
 *   the Bot changes; a failure after that puts the Bot back as it was,
 *   reason included.
 * - purge: only after retention, once no archived entry remains, and never
 *   over a restore that won the race.
 */
import { projectIdForBotId, type BotId } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import {
  BotTurnsRunningError,
  createBotArchiveService,
  type BotActivityStop,
} from '../archive';
import {
  botDeletedScheduleReason,
  createBotDeletionService,
  type BotArchivedEntryRestore,
  type BotDeletionDependencies,
} from '../deletion';
import { createBotRegistryStore } from '../registry-store';

const DAY = 24 * 60 * 60 * 1000;

function enoent(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT' });
}

interface SetupOptions {
  readonly turnsRunning?: () => boolean;
  readonly tasks?: readonly string[];
  readonly failTask?: string;
  readonly failSchedulesStop?: boolean;
}

interface FixtureHooks {
  beforeTask?: () => Promise<void>;
  /** The work-entry registry cannot be read (a strict read rejects). */
  tasksUnreadable?: boolean;
  failMark?: boolean;
  failClear?: boolean;
}

interface Fixture {
  readonly store: ReturnType<typeof createBotRegistryStore>;
  readonly archive: ReturnType<typeof createBotArchiveService>;
  readonly deletion: ReturnType<typeof createBotDeletionService>;
  readonly created: BotRecord;
  readonly projectId: string;
  readonly record: () => BotRecord | undefined;
  readonly stopped: string[];
  readonly archivedTasks: string[];
  /** The Bot's live Tasks, as its work-entry registry lists them. */
  readonly tasks: string[];
  readonly schedule: { reason: string | undefined };
  readonly markedWhileDeleted: boolean[];
  readonly hooks: FixtureHooks;
  readonly removed: BotId[];
  readonly writes: () => number;
  readonly setArchived: (count: number) => void;
  readonly advance: (ms: number) => void;
}

async function setup(options: SetupOptions = {}): Promise<Fixture> {
  let bots: string | undefined;
  let clock = Date.UTC(2026, 10, 30);
  let writes = 0;
  const store = createBotRegistryStore({
    filePath: '/s/bots.json',
    now: () => new Date(clock),
    isEnabled: () => true,
    projectExists: () => Promise.resolve(true),
    log: () => undefined,
    fileSystem: {
      readFile: () =>
        bots === undefined ? Promise.reject(enoent()) : Promise.resolve(bots),
      rename: () => Promise.resolve(),
      readdir: () => Promise.resolve([]),
      unlink: () => Promise.resolve(),
    },
    writeAtomically: (_path: string, contents: string) => {
      bots = contents;
      writes += 1;
      return Promise.resolve();
    },
  });
  const created = await store.create({ name: 'Scout', pins: ['p1'] });
  const turnsRunning = options.turnsRunning ?? ((): boolean => false);
  const stopped: string[] = [];
  const archive = createBotArchiveService({
    store,
    log: () => undefined,
    timeoutMs: 1000,
    beginStops: (_target, _signal, archiveOptions): BotActivityStop[] => {
      const stops: BotActivityStop[] = [];
      if (archiveOptions.refuseRunningTurns)
        stops.push({
          kind: 'turns',
          count: () => Promise.resolve(turnsRunning() ? 1 : 0),
          stop: () =>
            turnsRunning()
              ? Promise.reject(new BotTurnsRunningError())
              : Promise.resolve(),
          commit: () => Promise.resolve(),
          rollback: () => Promise.resolve(),
        });
      stops.push({
        kind: 'schedules',
        count: () => Promise.resolve(0),
        stop: () => {
          if (options.failSchedulesStop)
            return Promise.reject(new Error('scheduler unavailable'));
          stopped.push('schedules');
          return Promise.resolve();
        },
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      });
      return stops;
    },
  });
  const record = (): BotRecord | undefined =>
    store.snapshot().find((bot) => bot.botId === created.botId);
  const tasks = [...(options.tasks ?? [])];
  const archivedTasks: string[] = [];
  // The schedule reason as main stores it: present or not.
  const schedule: { reason: string | undefined } = { reason: undefined };
  // Whether the Bot was tombstoned each time a reason was written.
  const markedWhileDeleted: boolean[] = [];
  const hooks: FixtureHooks = {};
  let archivedCount = 0;
  const removed: BotId[] = [];
  const dependencies: BotDeletionDependencies = {
    store,
    archive,
    hasRunningTurns: () => Promise.resolve(turnsRunning()),
    listTasks: () =>
      hooks.tasksUnreadable
        ? Promise.reject(new Error('EACCES: work entries'))
        : Promise.resolve([...tasks]),
    archiveTask: async (_projectId, entryId) => {
      await hooks.beforeTask?.();
      if (entryId === options.failTask) throw new Error('capture failed');
      tasks.splice(tasks.indexOf(entryId), 1);
      archivedTasks.push(entryId);
      archivedCount += 1;
    },
    tombstone: (botId, revision) =>
      store.delete(botId, revision, {
        scope: 'a'.repeat(64),
        fingerprint: `${revision}`.padStart(64, '0'),
      }),
    markSchedulesDeleted: (_botId, reason) => {
      if (hooks.failMark) return Promise.reject(new Error('disk full'));
      markedWhileDeleted.push(record()?.deletedAt != null);
      schedule.reason = reason;
      return Promise.resolve(['Nightly']);
    },
    clearSchedulesDeletedReason: () => {
      if (hooks.failClear) return Promise.reject(new Error('disk full'));
      schedule.reason = undefined;
      return Promise.resolve();
    },
    countArchivedEntries: () => Promise.resolve(archivedCount),
    retentionDays: () => Promise.resolve(30),
    removeBotFiles: (botId) => {
      removed.push(botId);
      return Promise.resolve();
    },
    isEnabled: () => true,
    log: () => undefined,
    now: () => clock,
  };
  const deletion = createBotDeletionService(dependencies);
  return {
    store,
    archive,
    deletion,
    created,
    projectId: projectIdForBotId(created.botId),
    record,
    stopped,
    archivedTasks,
    tasks,
    schedule,
    markedWhileDeleted,
    hooks,
    removed,
    writes: (): number => writes,
    setArchived: (count: number): void => {
      archivedCount = count;
    },
    advance: (ms: number): void => {
      clock += ms;
    },
  };
}

/** An archived entry restore whose steps a test can watch and fail. */
function entryRestore(
  t: Fixture,
  behavior: {
    readFails?: boolean;
    /** Fails before any durable write. */
    restoreFails?: boolean;
    /** Brings Task `t1` back and commits `restoredTo`, then fails. */
    failsAfterCommit?: boolean;
    /** The re-read after a failure cannot tell. */
    probeFails?: boolean;
  } = {},
): BotArchivedEntryRestore<string, string> & { steps: string[] } {
  const steps: string[] = [];
  let committed = false;
  return {
    steps,
    read: () => {
      steps.push(`read:${t.record()?.deletedAt == null ? 'live' : 'deleted'}`);
      return behavior.readFails
        ? Promise.reject(new Error('Archived container c1 was not found'))
        : Promise.resolve('manifest');
    },
    restore: (manifest) => {
      steps.push(
        `restore:${t.record()?.deletedAt == null ? 'live' : 'deleted'}`,
      );
      if (behavior.failsAfterCommit) {
        t.tasks.push('t1');
        committed = true;
        return Promise.reject(new Error('purge after restore failed'));
      }
      return behavior.restoreFails
        ? Promise.reject(new Error('restore failed'))
        : Promise.resolve(`restored ${manifest}`);
    },
    restored: () =>
      behavior.probeFails
        ? Promise.reject(new Error('EIO: manifest'))
        : Promise.resolve(committed),
  };
}

describe('Bot deletion owner (CAN-7421)', () => {
  it('archives, archives Tasks, tombstones, then marks schedules', async () => {
    const t = await setup({ tasks: ['t1', 't2'] });
    const outcome = await t.deletion.delete(t.created.botId);
    expect(outcome.archivedTasks).toBe(2);
    expect(outcome.schedulesTurnedOff).toEqual(['Nightly']);
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));
    expect(t.markedWhileDeleted).toEqual([true]);
    expect(t.record()?.deletedAt).not.toBeNull();
    expect(t.record()?.archive?.state).toBe('archived');
    expect(t.record()?.name).toBe('Scout');
  });

  it('refuses while a turn runs and changes nothing', async () => {
    const t = await setup({ turnsRunning: () => true });
    const before = t.writes();
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'turns_running',
    });
    expect(t.stopped).toEqual([]);
    expect(t.writes()).toBe(before);
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.schedule.reason).toBeUndefined();
  });

  it('refuses a turn that starts after the quick check, before other stops', async () => {
    let calls = 0;
    const t = await setup({ turnsRunning: () => calls++ > 0 });
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'turns_running',
    });
    expect(t.stopped).toEqual([]);
    expect(t.record()?.archive).toBeUndefined();
    expect(t.record()?.deletedAt).toBeNull();
  });

  it('a failed archive leaves the Bot active with no deleted reason', async () => {
    const t = await setup({ failSchedulesStop: true });
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'archive_incomplete',
    });
    expect(t.record()?.archive).toBeUndefined();
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.schedule.reason).toBeUndefined();
  });

  it('a failed Task leaves the Bot archived with no deleted reason; Unarchive leaves none', async () => {
    const t = await setup({ tasks: ['t1', 't2'], failTask: 't2' });
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'tasks_incomplete',
    });
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.record()?.archive?.state).toBe('archived');
    expect(t.archivedTasks).toEqual(['t1']);
    expect(t.schedule.reason).toBeUndefined();
    await t.archive.unarchive(t.created.botId);
    expect(t.record()?.archive).toBeUndefined();
    expect(t.schedule.reason).toBeUndefined();
  });

  it('a retry after a failed Task finishes the delete', async () => {
    let failing = true;
    const t = await setup({ tasks: ['t1', 't2'] });
    t.hooks.beforeTask = (): Promise<void> =>
      failing ? Promise.reject(new Error('busy')) : Promise.resolve();
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'tasks_incomplete',
    });
    failing = false;
    const outcome = await t.deletion.delete(t.created.botId);
    expect(outcome.archivedTasks).toBe(2);
    expect(t.record()?.deletedAt).not.toBeNull();
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));
  });

  it('an Unarchive during the delete refuses the tombstone and writes no reason', async () => {
    const t = await setup({ tasks: ['t1'] });
    t.hooks.beforeTask = async (): Promise<void> => {
      t.hooks.beforeTask = undefined;
      await t.archive.unarchive(t.created.botId);
    };
    await expect(t.deletion.delete(t.created.botId)).rejects.toMatchObject({
      reason: 'changed_meanwhile',
    });
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.record()?.archive).toBeUndefined();
    expect(t.schedule.reason).toBeUndefined();
  });

  it('a failed reason write after the tombstone keeps the delete; the next call writes it', async () => {
    const t = await setup();
    t.hooks.failMark = true;
    const outcome = await t.deletion.delete(t.created.botId);
    expect(outcome.bot.deletedAt).not.toBeNull();
    expect(outcome.schedulesTurnedOff).toEqual([]);
    expect(t.schedule.reason).toBeUndefined();
    t.hooks.failMark = false;
    const again = await t.deletion.delete(t.created.botId);
    expect(again.bot.revision).toBe(outcome.bot.revision);
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));
  });

  it('an unreadable work-entry registry refuses the delete and changes nothing', async () => {
    const t = await setup({ tasks: ['t1'] });
    const before = t.record();
    const writes = t.writes();
    t.hooks.tasksUnreadable = true;
    await expect(t.deletion.delete(t.created.botId)).rejects.toThrow('EACCES');
    expect(t.record()).toEqual(before);
    expect(t.writes()).toBe(writes);
    expect(t.stopped).toEqual([]);
    expect(t.archivedTasks).toEqual([]);
    expect(t.schedule.reason).toBeUndefined();

    t.hooks.tasksUnreadable = false;
    const { archivedTasks } = await t.deletion.delete(t.created.botId);
    expect(archivedTasks).toBe(1);
    expect(t.record()?.deletedAt).not.toBeNull();
  });

  it('converges: concurrent calls join one delete', async () => {
    const t = await setup();
    const [a, b] = await Promise.all([
      t.deletion.delete(t.created.botId),
      t.deletion.delete(t.created.botId),
    ]);
    expect(a.bot.deletedAt).toBe(b.bot.deletedAt);
  });

  it('never deletes the default Bot', async () => {
    const t = await setup();
    await expect(t.deletion.delete('app_advisor')).rejects.toMatchObject({
      reason: 'default_bot_protected',
    });
  });
});

describe('Restoring a deleted Bot with an archived entry (CAN-7421)', () => {
  it('reads the entry first, clears the reason, restores the Bot, then the entry', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    const entry = entryRestore(t);
    await expect(t.deletion.restoreForEntry(t.projectId, entry)).resolves.toBe(
      'restored manifest',
    );
    expect(entry.steps).toEqual(['read:deleted', 'restore:live']);
    const restored = t.record();
    expect(restored?.deletedAt).toBeNull();
    expect(restored?.archive).toBeUndefined();
    expect(restored?.pins).toEqual([]);
    expect(restored?.name).toBe('Scout');
    expect(t.schedule.reason).toBeUndefined();
  });

  it('a missing, expired or removed entry leaves the deleted Bot untouched', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    const before = t.record();
    const writes = t.writes();
    const entry = entryRestore(t, { readFails: true });
    await expect(
      t.deletion.restoreForEntry(t.projectId, entry),
    ).rejects.toThrow('was not found');
    expect(entry.steps).toEqual(['read:deleted']);
    expect(t.record()).toEqual(before);
    expect(t.writes()).toBe(writes);
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));
  });

  it('an entry restore that fails before any durable write puts the Bot back as it was, reason included; a retry works', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    await t.store.create({ name: 'Scout' });
    const before = t.record();
    await expect(
      t.deletion.restoreForEntry(
        t.projectId,
        entryRestore(t, { restoreFails: true }),
      ),
    ).rejects.toThrow('restore failed');
    const after = t.record();
    expect(after?.deletedAt).toBe(before?.deletedAt);
    expect(after?.archive).toEqual(before?.archive);
    expect(after?.name).toBe('Scout');
    expect(after?.pins).toEqual(before?.pins);
    expect(after?.revision).toBeGreaterThan(before?.revision ?? 0);
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));

    await t.deletion.restoreForEntry(t.projectId, entryRestore(t));
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.record()?.name).toBe('Scout (restored)');
  });

  it('an entry restore that fails after its durable write keeps the Bot restored, and the purge never runs', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    await expect(
      t.deletion.restoreForEntry(
        t.projectId,
        entryRestore(t, { failsAfterCommit: true }),
      ),
    ).rejects.toThrow('purge after restore failed');
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.schedule.reason).toBeUndefined();
    t.advance(31 * DAY);
    t.setArchived(0);
    expect(await t.deletion.purgeIfDone(t.projectId)).toBe(false);
    expect(t.removed).toEqual([]);
    expect(t.tasks).toEqual(['t1']);
  });

  it('a failed entry restore whose outcome cannot be read keeps the Bot restored', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    await expect(
      t.deletion.restoreForEntry(
        t.projectId,
        entryRestore(t, { restoreFails: true, probeFails: true }),
      ),
    ).rejects.toThrow('restore failed');
    expect(t.record()?.deletedAt).toBeNull();
  });

  it('a failed entry restore that left a live Task keeps the Bot restored', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    const entry = entryRestore(t, { restoreFails: true });
    const restore = entry.restore.bind(entry);
    entry.restore = (manifest): Promise<string> => {
      // A failed cleanup left the new Task row behind.
      t.tasks.push('t1');
      return restore(manifest);
    };
    await expect(
      t.deletion.restoreForEntry(t.projectId, entry),
    ).rejects.toThrow('restore failed');
    expect(t.record()?.deletedAt).toBeNull();
  });

  it('a failed reason clear leaves the Bot deleted with its reason', async () => {
    const t = await setup();
    await t.deletion.delete(t.created.botId);
    const before = t.record();
    t.hooks.failClear = true;
    await expect(
      t.deletion.restoreForEntry(t.projectId, entryRestore(t)),
    ).rejects.toThrow('disk full');
    expect(t.record()).toEqual(before);
    expect(t.schedule.reason).toBe(botDeletedScheduleReason('Scout'));
  });

  it('an undo leaves a Bot edited meanwhile live', async () => {
    const t = await setup();
    const { bot: tombstone } = await t.deletion.delete(t.created.botId);
    await t.store.restoreDeleted(t.created.botId);
    const live = t.record();
    await t.store.update(t.created.botId, live?.revision ?? 0, {
      description: 'edited',
    });
    const kept = await t.store.revertRestoreDeleted(tombstone);
    expect(kept.deletedAt).toBeNull();
    expect(kept.description).toBe('edited');
  });

  it('two restores of one Bot run in turn: a failed one never deletes the other', async () => {
    const t = await setup({ tasks: ['t1', 't2'] });
    await t.deletion.delete(t.created.botId);
    const [first, second] = await Promise.allSettled([
      t.deletion.restoreForEntry(
        t.projectId,
        entryRestore(t, { restoreFails: true }),
      ),
      t.deletion.restoreForEntry(t.projectId, entryRestore(t)),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(t.record()?.deletedAt).toBeNull();
    expect(t.schedule.reason).toBeUndefined();
  });

  it('a live Bot and another project only run the entry restore', async () => {
    const t = await setup();
    const writes = t.writes();
    const entry = entryRestore(t);
    await t.deletion.restoreForEntry(t.projectId, entry);
    await t.deletion.restoreForEntry('workspace-one', entryRestore(t));
    expect(entry.steps).toEqual(['read:live', 'restore:live']);
    expect(t.writes()).toBe(writes);
  });
});

describe('Purging a deleted Bot (CAN-7421)', () => {
  it('purges folder, memory and tombstone only after retention with no archives', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    expect(await t.deletion.purgeIfDone(t.projectId)).toBe(false);
    t.advance(31 * DAY);
    expect(await t.deletion.purgeIfDone(t.projectId)).toBe(false);
    t.setArchived(0);
    expect(await t.deletion.purgeIfDone(t.projectId)).toBe(true);
    expect(t.removed).toEqual([t.created.botId]);
    expect(t.record()).toBeUndefined();
  });

  it('an unreadable work-entry registry during the purge sweep purges nothing', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    t.advance(31 * DAY);
    t.setArchived(0);
    t.hooks.tasksUnreadable = true;
    await expect(t.deletion.purgeIfDone(t.projectId)).rejects.toThrow('EACCES');
    expect(t.removed).toEqual([]);
    expect(t.record()?.deletedAt).not.toBeNull();
  });

  it('a deleted Bot whose registry still lists a Task is never purged', async () => {
    const t = await setup({ tasks: ['t1'] });
    await t.deletion.delete(t.created.botId);
    t.tasks.push('t2');
    t.advance(31 * DAY);
    t.setArchived(0);
    expect(await t.deletion.purgeIfDone(t.projectId)).toBe(false);
    expect(t.removed).toEqual([]);
  });

  it('a restore that won the race keeps its Bot from the purge', async () => {
    const t = await setup();
    const { bot } = await t.deletion.delete(t.created.botId);
    await t.deletion.restoreForEntry(t.projectId, entryRestore(t));
    await expect(
      t.store.purgeDeleted(t.created.botId, bot.deletedAt ?? ''),
    ).rejects.toMatchObject({ reason: 'unknown_bot' });
    expect(t.record()?.deletedAt).toBeNull();
  });
});
