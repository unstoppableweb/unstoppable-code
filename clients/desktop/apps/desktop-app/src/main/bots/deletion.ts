import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import type { BotShareStopResponse } from '@canopy/desktop-shared/lib/bot-share';
import {
  BotArchiveIncompleteError,
  isBotTurnsRunningRefusal,
  type BotArchiveService,
} from './archive';
import {
  BotRegistryError,
  botArchiveLifecycle,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';

const DAY_MS = 24 * 60 * 60 * 1000;

export type BotDeleteFailure =
  | 'turns_running'
  | 'archive_incomplete'
  | 'tasks_incomplete'
  | 'changed_meanwhile'
  | 'sharing_not_stopped'
  | 'share_unconfirmed';

const SHARE_UNAVAILABLE_MESSAGE =
  'Sharing couldn’t be checked or stopped, so this Bot wasn’t deleted. Try again.';

const SHARED_MEANWHILE_MESSAGE =
  'This Bot is archived, but not deleted: it was shared while it was being deleted, and sharing couldn’t be stopped. Try deleting it again.';

export class BotDeleteError extends Error {
  constructor(
    readonly reason: BotDeleteFailure,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = 'BotDeleteError';
  }
}

export interface BotDeleteOutcome {
  readonly bot: BotRecord;
  readonly archivedTasks: number;
  readonly schedulesTurnedOff: readonly string[];
}

export interface BotDeletionShare {
  takeDeleteAcceptance(botId: BotId): Promise<boolean>;
  stopForDelete(
    botId: BotId,
    acceptUnreadable: boolean,
  ): Promise<BotShareStopResponse>;
  runIfUnshared(botId: BotId, run: () => Promise<void>): Promise<boolean>;
}

export interface BotDeletionDependencies {
  readonly store: Pick<
    BotRegistryStore,
    | 'load'
    | 'snapshot'
    | 'restoreDeleted'
    | 'revertRestoreDeleted'
    | 'purgeDeleted'
  >;
  readonly archive: Pick<BotArchiveService, 'archive'> &
    Partial<Pick<BotArchiveService, 'reactivate'>>;
  readonly share: BotDeletionShare;
  readonly hasRunningTurns: (projectId: string) => Promise<boolean>;
  readonly listTasks: (projectId: string) => Promise<readonly string[]>;
  readonly archiveTask: (projectId: string, entryId: string) => Promise<void>;
  readonly tombstone: (
    botId: BotId,
    expectedRevision: number,
  ) => Promise<BotRecord>;
  readonly markSchedulesDeleted: (
    botId: BotId,
    reason: string,
  ) => Promise<readonly string[]>;
  readonly clearSchedulesDeletedReason: (botId: BotId) => Promise<void>;
  readonly countArchivedEntries: (projectId: string) => Promise<number>;
  readonly retentionDays: (projectId: string) => Promise<number>;
  readonly removeBotFiles: (botId: BotId) => Promise<void>;
  readonly withBotPurgeLayoutHolds?: (
    botId: BotId,
    run: () => Promise<void>,
  ) => Promise<void>;
  readonly isEnabled: () => boolean;
  readonly log: (message: string, error?: unknown) => void;
  readonly now?: () => number;
}

export interface BotArchivedEntryRestore<Entry, Result> {
  read(): Promise<Entry>;
  restore(entry: Entry): Promise<Result>;
  restored(entry: Entry): Promise<boolean>;
}

export interface BotDeletionService {
  delete(botId: string, expectedRevision?: number): Promise<BotDeleteOutcome>;
  restoreForEntry<Entry, Result>(
    projectId: string,
    entry: BotArchivedEntryRestore<Entry, Result>,
  ): Promise<Result>;
  purgeIfDone(projectId: string): Promise<boolean>;
}

export function botDeletedScheduleReason(name: string): string {
  return `Turned off because the Bot ${name} was deleted.`;
}

function customBotId(botId: string): BotId {
  if (!isBotId(botId)) throw new BotRegistryError('invalid_input');
  if (botId === APP_ADVISOR_BOT_ID)
    throw new BotRegistryError('default_bot_protected');
  return botId;
}

function customBotForProject(projectId: string): BotId | null {
  const botId = botIdForProjectId(projectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID ? null : botId;
}

export function createBotDeletionService(
  dependencies: BotDeletionDependencies,
): BotDeletionService {
  const running = new Map<BotId, Promise<BotDeleteOutcome>>();
  const restoreQueues = new Map<BotId, Promise<void>>();
  const now = dependencies.now ?? Date.now;

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
  }

  function requireEnabled(): void {
    if (!dependencies.isEnabled()) throw new BotRegistryError('experiment_off');
  }

  async function stopShare(
    botId: BotId,
    acceptUnreadable: boolean,
  ): Promise<BotShareStopResponse> {
    try {
      return await dependencies.share.stopForDelete(botId, acceptUnreadable);
    } catch (error) {
      log('Could not stop sharing a Bot before its delete', error);
      return {
        ok: false,
        reason: 'failed',
        message: SHARE_UNAVAILABLE_MESSAGE,
      };
    }
  }

  async function read(botId: BotId): Promise<BotRecord | undefined> {
    await dependencies.store.load();
    return dependencies.store
      .snapshot()
      .find((candidate) => candidate.botId === botId);
  }

  async function finish(
    bot: BotRecord,
    archivedTasks: number,
  ): Promise<BotDeleteOutcome> {
    let schedulesTurnedOff: readonly string[] = [];
    try {
      schedulesTurnedOff = await dependencies.markSchedulesDeleted(
        bot.botId,
        botDeletedScheduleReason(bot.name),
      );
    } catch (error) {
      log('Could not mark the schedules of a deleted Bot', error);
    }
    return { bot, archivedTasks, schedulesTurnedOff };
  }

  async function restoreChangedNothing<Entry>(
    projectId: string,
    entry: BotArchivedEntryRestore<Entry, unknown>,
    archived: Entry,
  ): Promise<boolean> {
    try {
      if (await entry.restored(archived)) return false;
      return (await dependencies.listTasks(projectId)).length === 0;
    } catch (error) {
      log('Could not read the outcome of a failed restore', error);
      return false;
    }
  }

  async function undoRestore(
    tombstone: BotRecord,
    revert: boolean,
  ): Promise<void> {
    if (revert) {
      try {
        const reverted = await dependencies.share.runIfUnshared(
          tombstone.botId,
          async () => {
            await dependencies.store.revertRestoreDeleted(tombstone);
          },
        );
        if (!reverted)
          log('A Bot may be shared since its restore; it stays restored');
      } catch (error) {
        log('Could not put back a deleted Bot after a failed restore', error);
      }
    } else {
      log('A failed restore made a durable change; its Bot stays restored');
    }
    const current = await read(tombstone.botId).catch(() => undefined);
    if (current?.deletedAt == null) return;
    try {
      await dependencies.markSchedulesDeleted(
        tombstone.botId,
        botDeletedScheduleReason(current.name),
      );
    } catch (error) {
      log('Could not mark the schedules of a deleted Bot again', error);
    }
  }

  function serializeRestore<Result>(
    botId: BotId,
    run: () => Promise<Result>,
  ): Promise<Result> {
    const previous = restoreQueues.get(botId) ?? Promise.resolve();
    const next = previous.then(run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    restoreQueues.set(botId, settled);
    void settled.then(() => {
      if (restoreQueues.get(botId) === settled) restoreQueues.delete(botId);
    });
    return next;
  }

  async function runDelete(
    botId: BotId,
    expectedRevision: number | undefined,
  ): Promise<BotDeleteOutcome> {
    const acceptUnreadable = await dependencies.share
      .takeDeleteAcceptance(botId)
      .catch((error: unknown) => {
        log('Could not read whether a Bot delete may skip its share', error);
        return false;
      });
    const record = await read(botId);
    if (record === undefined || record.kind !== 'custom')
      throw new BotRegistryError('unknown_bot');
    if (record.deletedAt !== null) return finish(record, 0);
    const projectId = projectIdForBotId(botId);
    if (
      expectedRevision !== undefined &&
      botArchiveLifecycle(record) === 'active' &&
      record.revision !== expectedRevision
    )
      throw new BotRegistryError('revision_conflict');

    if (
      botArchiveLifecycle(record) === 'active' &&
      (await dependencies.hasRunningTurns(projectId))
    )
      throw new BotDeleteError('turns_running');
    await dependencies.listTasks(projectId);

    const stopped = await stopShare(botId, acceptUnreadable);
    if (!stopped.ok)
      throw new BotDeleteError(
        stopped.reason === 'share_state_unreadable' ||
          stopped.reason === 'unconfirmed' ||
          stopped.reason === 'other_account'
          ? 'share_unconfirmed'
          : 'sharing_not_stopped',
        stopped.message,
      );
    if ((await read(botId))?.revision !== record.revision)
      throw new BotDeleteError('changed_meanwhile');

    let archived: BotRecord;
    try {
      ({ bot: archived } = await dependencies.archive.archive(botId, {
        refuseRunningTurns: true,
      }));
    } catch (error) {
      if (isBotTurnsRunningRefusal(error))
        throw new BotDeleteError('turns_running');
      if (error instanceof BotArchiveIncompleteError)
        throw new BotDeleteError('archive_incomplete', error.message);
      throw error;
    }
    if (botArchiveLifecycle(archived) !== 'archived')
      throw new BotDeleteError('archive_incomplete');

    let archivedTasks = 0;
    for (const entryId of await dependencies.listTasks(projectId)) {
      try {
        await dependencies.archiveTask(projectId, entryId);
        archivedTasks += 1;
      } catch (error) {
        log('Could not archive a Task of a Bot being deleted', error);
        throw new BotDeleteError(
          'tasks_incomplete',
          'The Bot is archived, but some of its tasks could not be moved to Archived and deleted. Try deleting it again.',
        );
      }
    }

    const current = await read(botId);
    if (current === undefined) throw new BotRegistryError('unknown_bot');
    if (current.deletedAt !== null) return finish(current, archivedTasks);
    if (botArchiveLifecycle(current) !== 'archived')
      throw new BotDeleteError('changed_meanwhile');
    if (!(await stopShare(botId, acceptUnreadable)).ok)
      throw new BotDeleteError('sharing_not_stopped', SHARED_MEANWHILE_MESSAGE);
    try {
      const bot = await dependencies.tombstone(botId, current.revision);
      return await finish(bot, archivedTasks);
    } catch (error) {
      if (error instanceof BotRegistryError && error.outcomeUnknown) {
        const settled = await read(botId).catch(() => undefined);
        if (settled?.deletedAt != null) return finish(settled, archivedTasks);
      }
      if (
        error instanceof BotRegistryError &&
        error.reason === 'revision_conflict'
      )
        throw new BotDeleteError('changed_meanwhile');
      throw error;
    }
  }

  return {
    async delete(
      botId: string,
      expectedRevision?: number,
    ): Promise<BotDeleteOutcome> {
      requireEnabled();
      const id = customBotId(botId);
      const existing = running.get(id);
      if (existing !== undefined) return existing;
      const attempt = runDelete(id, expectedRevision).finally(() => {
        running.delete(id);
      });
      running.set(id, attempt);
      return attempt;
    },

    async restoreForEntry<Entry, Result>(
      projectId: string,
      entry: BotArchivedEntryRestore<Entry, Result>,
    ): Promise<Result> {
      const botId = customBotForProject(projectId);
      if (botId === null) return entry.restore(await entry.read());
      requireEnabled();
      return serializeRestore(botId, async () => {
        const archived = await entry.read();
        const record = await read(botId);
        if (record?.kind !== 'custom' || record.deletedAt === null)
          return entry.restore(archived);
        try {
          await dependencies.clearSchedulesDeletedReason(botId);
          const restoreBot = (): Promise<BotRecord> =>
            dependencies.store.restoreDeleted(botId);
          await (dependencies.archive.reactivate?.(botId, restoreBot) ??
            restoreBot());
          return await entry.restore(archived);
        } catch (error) {
          await undoRestore(
            record,
            await restoreChangedNothing(projectId, entry, archived),
          );
          throw error;
        }
      });
    },

    async purgeIfDone(projectId: string): Promise<boolean> {
      const botId = customBotForProject(projectId);
      if (botId === null || !dependencies.isEnabled()) return false;
      const record = await read(botId);
      if (record?.kind !== 'custom' || record.deletedAt === null) return false;
      const deletedAt = Date.parse(record.deletedAt);
      const retentionDays = await dependencies.retentionDays(projectId);
      if (
        !Number.isFinite(deletedAt) ||
        deletedAt + retentionDays * DAY_MS > now()
      )
        return false;
      if ((await dependencies.countArchivedEntries(projectId)) > 0)
        return false;
      if ((await dependencies.listTasks(projectId)).length > 0) return false;
      const tombstoneDeletedAt = record.deletedAt;
      const purgeFilesAndRecord = async (): Promise<void> => {
        await dependencies.removeBotFiles(botId);
        await dependencies.store.purgeDeleted(botId, tombstoneDeletedAt);
      };
      if (dependencies.withBotPurgeLayoutHolds) {
        await dependencies.withBotPurgeLayoutHolds(botId, purgeFilesAndRecord);
      } else {
        await purgeFilesAndRecord();
      }
      return true;
    },
  };
}
