import {
  BOT_ARCHIVE_SHARE_REFUSALS,
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  type BotArchiveParams,
  type BotArchiveProgressParams,
  type BotArchiveProgressResult,
  type BotArchiveResult,
  type BotDeleteParams,
  type BotRecord,
  type BotResult,
} from '@canopy/protocol/canopy-core';
import type { BotShareStopResponse } from '@canopy/protocol/bots/share-desktop';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { BotArchiveIncompleteError, type BotArchiveService } from './archive';
import { toCoreBotOperationError } from './bot-home';
import { BotDeleteError, type BotDeletionService } from './deletion';

/**
 * What main's proven owner connection needs beyond B1's grants to archive and
 * unarchive a Bot (`core.bots.archive` and `.unarchive`, BOTS-56). Delete
 * stays under B1's `core.bots.write`.
 */
export const CORE_BOTS_ARCHIVE_OWNER_GRANTS = [
  BOT_GRANTS.archiveWrite,
] as const;

export interface CoreBotsArchiveModuleOptions {
  readonly archiveService: BotArchiveService;
  readonly deletionService: BotDeletionService;
  /**
   * Re-reads the Labs gate before each call, so the cached gate the services
   * check matches the person's current choice (it starts closed).
   */
  readonly refreshEnabled?: () => Promise<unknown>;
  /** Projects a saved record for the caller, as B1's registry writes do. */
  readonly projectVisible?: (record: BotRecord) => Promise<BotRecord>;
  /**
   * Awaited before each call: work that must finish first, such as startup
   * recovery of interrupted archives.
   */
  readonly ready?: () => Promise<void>;
  /**
   * CAN-9988 on core-daemon (CAN-9910): the stop of the Bot's share, then
   * `run` with its result, as one task in the Bot's share queue
   * (`BotShareHandlers.stopThenRun`), so a Share asked for meanwhile finds
   * the Bot archived. Absent when this host doesn't serve sharing: an
   * archive that asks to stop sharing (`stopSharing: true`) is then refused
   * and nothing is archived.
   */
  readonly stopShareThenRun?: <T>(
    botId: BotArchiveParams['botId'],
    run: (stopped: BotShareStopResponse) => Promise<T>,
  ) => Promise<T>;
}

const archiveShareRefusal = (
  reason: keyof typeof BOT_ARCHIVE_SHARE_REFUSALS,
): BotDeleteError =>
  new BotDeleteError(reason, BOT_ARCHIVE_SHARE_REFUSALS[reason]);

function toBotArchiveDeleteOperationError(
  error: unknown,
): CanopyOperationError {
  if (error instanceof BotArchiveIncompleteError) {
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.bots.archiveIncomplete',
      message: error.message,
      details: { reason: 'archive_incomplete', steps: [...error.steps] },
      retry: { kind: 'never' },
    });
  }
  if (error instanceof BotDeleteError) {
    if (error.reason === 'turns_running') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.turnsRunning',
        message: error.message,
        details: { reason: 'turns_running' },
        retry: { kind: 'never' },
      });
    }
    if (error.reason === 'archive_incomplete') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.archiveIncomplete',
        message: error.message,
        details: { reason: 'archive_incomplete' },
        retry: { kind: 'never' },
      });
    }
    if (error.reason === 'tasks_incomplete') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.tasksIncomplete',
        message: error.message,
        details: { reason: 'tasks_incomplete' },
        retry: { kind: 'never' },
      });
    }
    // CAN-9594: as Electron main's own delete answers them.
    if (error.reason === 'sharing_not_stopped') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.sharingNotStopped',
        message: error.message,
        details: { reason: 'sharing_not_stopped' },
        retry: { kind: 'never' },
      });
    }
    if (error.reason === 'share_unconfirmed') {
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.shareUnconfirmed',
        message: error.message,
        details: { reason: 'share_unconfirmed' },
        retry: { kind: 'never' },
      });
    }
    if (error.reason === 'changed_meanwhile') {
      return new CanopyOperationError({
        kind: 'conflict',
        code: 'core.bots.revisionConflict',
        message: error.message,
        details: { reason: 'revision_conflict' },
        retry: { kind: 'never' },
      });
    }
  }
  return toCoreBotOperationError(error);
}

/**
 * Core Bots archive, unarchive, archive-progress and delete module (CAN-9910,
 * Slice B3b). Wraps the archive and deletion services as protocol handlers.
 * Callers supply the services, whose `beginStops` and dependency callbacks
 * decide how activity is stopped and Tasks are archived.
 */
export function createCoreBotsArchiveModule(
  options: CoreBotsArchiveModuleOptions,
): RuntimeModule {
  const { archiveService, deletionService } = options;
  const project =
    options.projectVisible ??
    ((record: BotRecord): Promise<BotRecord> => Promise.resolve(record));
  const prepare = async (): Promise<void> => {
    await options.refreshEnabled?.();
    await options.ready?.();
  };

  return defineRuntimeModule({
    name: 'core.bots.archive',
    plane: 'core',
    definitions: {
      queries: {
        'core.bots.archive.progress':
          BOT_QUERY_DEFINITIONS['core.bots.archive.progress'],
      },
      instructions: {
        'core.bots.archive': BOT_INSTRUCTION_DEFINITIONS['core.bots.archive'],
        'core.bots.unarchive':
          BOT_INSTRUCTION_DEFINITIONS['core.bots.unarchive'],
        'core.bots.delete': BOT_INSTRUCTION_DEFINITIONS['core.bots.delete'],
      },
      streams: {},
    },
    handlers: {
      queries: {
        'core.bots.archive.progress': async (
          params: BotArchiveProgressParams,
        ): Promise<BotArchiveProgressResult> => {
          try {
            await options.refreshEnabled?.();
            const steps = archiveService.progress(params.botId);
            return { steps };
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
      },
      instructions: {
        'core.bots.archive': async (
          params: BotArchiveParams,
        ): Promise<BotArchiveResult> => {
          const archiveNow = async (): Promise<BotArchiveResult> => {
            const { bot, steps } = await archiveService.archive(params.botId);
            return { bot: await project(bot), steps };
          };
          try {
            await prepare();
            // Only an explicit stop: a caller that stopped the share itself
            // (or keeps it) sends the Bot alone.
            if (params.stopSharing !== true) return await archiveNow();
            const { stopShareThenRun } = options;
            if (stopShareThenRun === undefined)
              throw archiveShareRefusal('sharing_not_stopped');
            return await stopShareThenRun(params.botId, (stopped) => {
              if (stopped.ok) return archiveNow();
              throw archiveShareRefusal(
                stopped.reason === 'share_state_unreadable' ||
                  stopped.reason === 'unconfirmed' ||
                  stopped.reason === 'other_account'
                  ? 'share_unconfirmed'
                  : 'sharing_not_stopped',
              );
            });
          } catch (error) {
            throw toBotArchiveDeleteOperationError(error);
          }
        },
        'core.bots.unarchive': async (
          params: BotArchiveParams,
        ): Promise<BotResult> => {
          try {
            await prepare();
            const bot = await archiveService.unarchive(params.botId);
            return { bot: await project(bot) };
          } catch (error) {
            throw toCoreBotOperationError(error);
          }
        },
        'core.bots.delete': async (
          params: BotDeleteParams,
        ): Promise<BotResult> => {
          try {
            await prepare();
            const { bot } = await deletionService.delete(
              params.botId,
              params.expectedRevision,
            );
            return { bot };
          } catch (error) {
            throw toBotArchiveDeleteOperationError(error);
          }
        },
      },
      streams: {},
    },
  });
}
