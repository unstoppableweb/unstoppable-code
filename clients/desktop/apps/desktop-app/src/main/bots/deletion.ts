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

/**
 * BOTS-27 (decision D6): the one owner of deleting a custom Bot, bringing a
 * deleted Bot back, and removing it for good.
 *
 * Delete runs in an order whose every prefix is a state the app already
 * knows, so a failure or a quit midway never leaves a half-deleted Bot and a
 * retry finishes the job:
 *
 * 1. Refuse while the Bot has a running turn, or while its work-entry
 *    registry cannot be read: delete and purge decide only from a strict
 *    read, never from a registry that merely looks empty.
 * 2. Stop sharing it (CAN-9594), whoever asked for the delete. A stop that
 *    fails refuses the delete with everything still in place.
 * 3. Archive the Bot (BOTS-56): it stops admitting work, a turn that started
 *    meanwhile refuses the delete before anything else stops, then its
 *    schedules, workflow runs, queued messages and watchers stop. A failure
 *    leaves it active, as a failed Archive does.
 * 4. Move each of its Tasks into the normal archive, restorable within the
 *    retention window. A failure leaves the Bot archived, not deleted.
 * 5. Stop sharing it again, in case another window shared it meanwhile: an
 *    archived Bot can't be published, so nothing can share it after this.
 *    Then write the tombstone (`deletedAt`). From here every read treats the Bot
 *    as unknown, its memory is refused at the memory policy, and its folder
 *    (home, Primary chat, attachments) and memory stay on disk.
 * 6. Mark every schedule it made or that targets it off with a visible
 *    reason ("... was deleted").
 *
 * The deleted reason on a schedule is true only while the Bot is
 * tombstoned: it is written after the tombstone, and cleared before a
 * restore clears the tombstone (and written back when that restore is
 * undone). A quit between two of those steps can therefore lose the reason
 * on a deleted Bot, which a later delete call writes again, but never leaves
 * it on a live or merely archived Bot.
 *
 * Restoring any archived entry of a deleted Bot, within the retention window,
 * restores the Bot: tombstone and archive state cleared, pins cleared, name,
 * settings, instructions, memory and Primary chat kept. The entry is read
 * (and so proven to exist and be within retention) before the Bot changes.
 * A restore that fails after that puts the Bot back as it was only when the
 * entry provably made no durable change: its archive is not marked restored
 * and the registry lists no Task. Otherwise (a Task came back, or the
 * outcome cannot be read) the Bot stays restored and the error is returned,
 * so a live Task never sits in a deleted Bot.
 *
 * Once the retention window has passed, the normal purge removed every
 * archived entry and the registry (read strictly) lists no Task, the Bot's
 * folder, its memory and its tombstone go together.
 * The caller holds the project's archive operation lock, which restore also
 * takes, so a restore and the purge never interleave.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type BotDeleteFailure =
  /** The Bot has a running turn; nothing was changed. */
  | 'turns_running'
  /** Some activity could not be stopped; the Bot is active again. */
  | 'archive_incomplete'
  /** The Bot is archived, but not every Task reached the archive yet. */
  | 'tasks_incomplete'
  /** The Bot was unarchived or edited while the delete ran. */
  | 'changed_meanwhile'
  /** Its share couldn't be stopped. */
  | 'sharing_not_stopped'
  /**
   * Its share couldn't be read or confirmed gone, or another account made
   * it: the person may forget it and delete anyway.
   */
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
  /** The tombstoned record. */
  readonly bot: BotRecord;
  /** Tasks this call moved into the archive. */
  readonly archivedTasks: number;
  /** Names of the schedules that are off because of the delete. */
  readonly schedulesTurnedOff: readonly string[];
}

/**
 * The Bot's share, through the queue its Share, Update and Stop use
 * (CAN-9594): Electron main's `BotShareHandlers`, which core-daemon's delete
 * reaches through `owner.bots.delete.host`. Keep the two copies of this
 * owner (desktop main and core-runtime) the same.
 */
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
  readonly archive: Pick<BotArchiveService, 'archive'>;
  readonly share: BotDeletionShare;
  /** Whether any chat of the Bot's project has a turn running now. */
  readonly hasRunningTurns: (projectId: string) => Promise<boolean>;
  /**
   * The Bot's Tasks (Work Entries), never its Bot-level `home` scope. Reads
   * the registry strictly: an unreadable one rejects, never reads as empty.
   */
  readonly listTasks: (projectId: string) => Promise<readonly string[]>;
  /** Move one Task into the normal archive; refuses rather than drops it. */
  readonly archiveTask: (projectId: string, entryId: string) => Promise<void>;
  /**
   * Write the tombstone at `expectedRevision` (`core.bots.delete`). A write
   * whose outcome is unknown rejects with `outcomeUnknown`.
   */
  readonly tombstone: (
    botId: BotId,
    expectedRevision: number,
  ) => Promise<BotRecord>;
  readonly markSchedulesDeleted: (
    botId: BotId,
    reason: string,
  ) => Promise<readonly string[]>;
  readonly clearSchedulesDeletedReason: (botId: BotId) => Promise<void>;
  /**
   * The archived entries of the project not yet restored; rejects when the
   * archive cannot be read, so nothing is purged on a guess.
   */
  readonly countArchivedEntries: (projectId: string) => Promise<number>;
  /** The Bot's archive retention in days. */
  readonly retentionDays: (projectId: string) => Promise<number>;
  /** Remove the Bot's folder and its memory and data directory. */
  readonly removeBotFiles: (botId: BotId) => Promise<void>;
  /**
   * Optional host hook that holds daemon panel-layout `dataCleanup` fences
   * across both `removeBotFiles` and `store.purgeDeleted` so deferred purges
   * are queued only after the Bot registry row commits its removal (CAN-9905).
   */
  readonly withBotPurgeLayoutHolds?: (
    botId: BotId,
    run: () => Promise<void>,
  ) => Promise<void>;
  readonly isEnabled: () => boolean;
  readonly log: (message: string, error?: unknown) => void;
  readonly now?: () => number;
}

/**
 * A restore of one archived entry, in two steps the deletion owner orders:
 * `read` proves the entry exists, belongs to the project and is within its
 * retention window (it throws otherwise), and `restore` restores it.
 * `restored` reads the entry again after `restore` failed: whether it is
 * durably restored (or partly so) now. It rejects when that cannot be read.
 */
export interface BotArchivedEntryRestore<Entry, Result> {
  read(): Promise<Entry>;
  restore(entry: Entry): Promise<Result>;
  restored(entry: Entry): Promise<boolean>;
}

export interface BotDeletionService {
  /**
   * Delete a custom Bot (see the module comment). An active Bot at another
   * revision than `expectedRevision` is refused; one an earlier delete
   * already archived is taken as it is, so a retry finishes the job.
   * Converges: a deleted Bot is returned as is, and a second call during a
   * delete joins it.
   */
  delete(botId: string, expectedRevision?: number): Promise<BotDeleteOutcome>;
  /**
   * Restore one archived entry of `projectId`, bringing its Bot back first
   * when it is a deleted custom Bot. In order: `entry.read()` (a refusal
   * changes nothing), the deleted reason off the Bot's schedules, the Bot
   * restored, then `entry.restore()`. When anything after the read fails
   * and the entry provably made no durable change, the Bot and its
   * schedules' reason are put back, so a refused restore leaves the Bot
   * deleted; when it did (or that cannot be read), the Bot stays restored.
   * Either way the error is rethrown. Any other project, a live Bot and a
   * Bot with no record just run the two steps.
   */
  restoreForEntry<Entry, Result>(
    projectId: string,
    entry: BotArchivedEntryRestore<Entry, Result>,
  ): Promise<Result>;
  /**
   * The purge's last step for a deleted Bot's project: when its retention
   * window has passed, no archived entry remains and the registry, read
   * strictly, lists no Task, remove its folder,
   * memory and tombstone together. Returns whether it did. The caller holds
   * the project's archive operation lock.
   */
  purgeIfDone(projectId: string): Promise<boolean>;
}

/** The visible reason on a schedule a delete turned off. */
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
  // Restores of one Bot's entries run one at a time, so one restore's undo
  // never deletes a Bot that another restore just brought back with it.
  const restoreQueues = new Map<BotId, Promise<void>>();
  const now = dependencies.now ?? Date.now;

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging never changes an outcome.
    }
  }

  function requireEnabled(): void {
    if (!dependencies.isEnabled()) throw new BotRegistryError('experiment_off');
  }

  /**
   * The share's stop for a delete (CAN-9594). A share owner that fails or
   * doesn't know the call, such as an older Electron main serving the
   * daemon's delete, reads as a stop that failed: the delete is refused,
   * never run with the share still live.
   */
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

  /**
   * 6. Once the Bot is tombstoned: its schedules stay off, saying why. The
   * delete has happened, so a failure here is logged, not returned; the
   * schedules are already off from the archive, and the next delete call
   * writes the reason again.
   */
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

  /**
   * Whether a failed entry restore provably made no durable change: its
   * archive is not marked restored and the registry lists no Task (a delete
   * archived them all, so any listed Task came back with this restore). A
   * read that fails counts as a change: undoing on a guess could hide a
   * live Task in a deleted Bot, while keeping the Bot only keeps data.
   */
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

  /**
   * After a restore of one of a deleted Bot's entries failed: when the
   * entry made no durable change (`revert`), the tombstone as it was (when
   * the record is still the restored one, and nobody shared the Bot while it
   * was back: a deleted Bot never has a live share); in every case, the deleted reason
   * on its schedules while the Bot is still deleted. Never throws; the
   * restore's own error is what the caller sees.
   */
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
    // A Bot someone changed meanwhile stays live, without the reason.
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
    // Used up by this delete, whatever its outcome. None when it can't be
    // read: the stop below then refuses an unreadable share record.
    const acceptUnreadable = await dependencies.share
      .takeDeleteAcceptance(botId)
      .catch((error: unknown) => {
        log('Could not read whether a Bot delete may skip its share', error);
        return false;
      });
    const record = await read(botId);
    if (record === undefined || record.kind !== 'custom')
      throw new BotRegistryError('unknown_bot');
    if (record.deletedAt !== null)
      // Converged; the reason is written again in case a quit lost it.
      return finish(record, 0);
    const projectId = projectIdForBotId(botId);
    // An edit made elsewhere after the person chose Delete refuses it.
    if (
      expectedRevision !== undefined &&
      botArchiveLifecycle(record) === 'active' &&
      record.revision !== expectedRevision
    )
      throw new BotRegistryError('revision_conflict');

    // 1. A quick refusal; the archive's first step checks again once the
    //    Bot admits no new work.
    if (
      botArchiveLifecycle(record) === 'active' &&
      (await dependencies.hasRunningTurns(projectId))
    )
      throw new BotDeleteError('turns_running');
    // An unreadable registry refuses before anything stops: it could hide
    // Tasks the delete would then leave live behind the tombstone.
    await dependencies.listTasks(projectId);

    // 2. Its share, before anything else stops.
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
    // The cloud can take a while: an edit or Unarchive made meanwhile
    // refuses the delete, as one made before it does.
    if ((await read(botId))?.revision !== record.revision)
      throw new BotDeleteError('changed_meanwhile');

    // 3. Stop everything else; an archived Bot returns as is.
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

    // 4. Tasks into the normal archive, listed again now the Bot admits no
    //    new work. A Task that fails, or a registry that became unreadable,
    //    leaves the Bot archived; the next delete picks up where this one
    //    stopped.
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

    // 5. The tombstone, at the revision as it is now: an Unarchive or an
    //    edit from another window meanwhile refuses the delete. The share is
    //    stopped after that read (CAN-9594): an archived Bot can't be
    //    published, so a later share needs an Unarchive, which moves the
    //    revision.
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
        // The write may have landed: the record says.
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
    // Async so a refusal rejects; everything before the first await runs
    // synchronously, so a concurrent call always finds the running delete.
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
        // The entry first: a missing, expired or already removed archive
        // refuses before the Bot changes.
        const archived = await entry.read();
        const record = await read(botId);
        // A live Bot (a delete still running has not written its
        // tombstone), or one the entry guards refuse, takes the ordinary
        // restore.
        if (record?.kind !== 'custom' || record.deletedAt === null)
          return entry.restore(archived);
        try {
          await dependencies.clearSchedulesDeletedReason(botId);
          await dependencies.store.restoreDeleted(botId);
          return await entry.restore(archived);
        } catch (error) {
          // Undo only what made no durable change: a Task this restore
          // brought back keeps its Bot live.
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
      // Strict: an unreadable registry rejects, and a listed Task (one a
      // failed restore left behind) keeps the Bot's folder.
      if ((await dependencies.listTasks(projectId)).length > 0) return false;
      // Files first: a tombstone left by a failed record write is retried by
      // the next sweep, while a record removed first would orphan the files.
      // Hold daemon panel-layout fences across both steps so deferred purges
      // queue only once purgeDeleted commits (CAN-9905).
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
