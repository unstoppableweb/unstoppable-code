import { createHash } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { stableStringify } from '@canopy/protocol/plans';
import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  BotArchiveParams,
  BotArchiveProgressParams,
  BotArchiveProgressResult,
  BotArchiveResult,
  BotCreateParams,
  BotDeleteParams,
  BotGetParams,
  BotListResult,
  BotMonitorStopParams,
  BotMonitorStopResult,
  BotMonitorsListResult,
  BotPlacementPinsSetParams,
  BotPlacementUpdateParams,
  BotRecord,
  BotResult,
  BotSetPinsParams,
  BotUnarchiveParams,
  BotUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  BOT_TURNS_RUNNING_REASON,
  BotArchiveIncompleteError,
  type BotArchiveService,
} from '../bots/archive';
import { BotDeleteError, type BotDeletionService } from '../bots/deletion';
import { isBotsExperimentEnabled } from '../bots/gate';
import { BotMonitorError } from '../bots/monitor-store';
import type { BotMonitorService } from '../bots/monitors';
import {
  BotRegistryError,
  getBotRegistryStore,
  type BotCreateInput,
  type BotRegistryReceipt,
  type BotRegistryFailure,
  type BotRegistryStore,
  type BotUpdatePatch,
} from '../bots/registry-store';
import {
  projectVisible,
  readVisibleBot,
  readVisibleBots,
} from '../bots/visibility';

export type CoreBotsQueryHandlers = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  | 'core.bots.list'
  | 'core.bots.get'
  | 'core.bots.archive.progress'
  | 'core.bots.monitors.list'
>;

export type CoreBotsInstructionHandlers = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  | 'core.bots.create'
  | 'core.bots.update'
  | 'core.bots.pins.set'
  | 'core.bots.placement.update'
  | 'core.bots.placement.pins.set'
  | 'core.bots.delete'
  | 'core.bots.archive'
  | 'core.bots.unarchive'
  | 'core.bots.monitors.stop'
>;

export interface CoreBotsHost {
  store: Pick<BotRegistryStore, 'create' | 'update' | 'setPins' | 'snapshot'>;
  visibility: {
    readVisibleBots(): Promise<BotRecord[]>;
    readVisibleBot(botId: string): Promise<BotRecord>;
    projectVisible(record: BotRecord): Promise<BotRecord>;
  };
  postCreate: readonly ((bot: BotRecord) => Promise<void>)[];
  /** BOTS-56; defaults to the main archive service on first use. */
  archive?: Pick<BotArchiveService, 'archive' | 'unarchive' | 'progress'>;
  /**
   * BOTS-27: the Bot deletion owner over this host's `store`. The desktop
   * host uses the main one; a host built without it refuses
   * `core.bots.delete` instead of reaching main's registry.
   */
  deletion?: Pick<BotDeletionService, 'delete'>;
  /** BOTS-21; defaults to the main monitor service on first use. */
  monitors?: Pick<BotMonitorService, 'list' | 'stop'>;
  /** BOTS-21; defaults to the `bots` Labs experiment. */
  isEnabled?: () => boolean;
}

export interface CoreBotsAdapter {
  queries: CoreBotsQueryHandlers;
  instructions: CoreBotsInstructionHandlers;
}

interface BotOperationErrorMapping {
  readonly kind:
    | 'not_found'
    | 'conflict'
    | 'already_exists'
    | 'invalid_argument'
    | 'failed_precondition'
    | 'capability_unavailable'
    | 'unavailable';
  readonly code?:
    | 'core.bots.notFound'
    | 'core.bots.revisionConflict'
    | 'core.bots.nameConflict'
    | 'core.bots.invalidInput'
    | 'core.bots.unknownProject'
    | 'core.bots.defaultBotProtected'
    | 'core.bots.unavailable'
    | 'core.bots.storageFailed'
    | 'core.bots.archiveInProgress'
    | 'core.bots.turnsRunning'
    | 'core.bots.tasksIncomplete';
  readonly message: string;
  readonly retry: { readonly kind: 'never' };
}

const BOT_OPERATION_ERRORS: Record<
  BotRegistryFailure,
  BotOperationErrorMapping
> = {
  unknown_bot: {
    kind: 'not_found',
    code: 'core.bots.notFound',
    message: 'This Bot is not available.',
    retry: { kind: 'never' },
  },
  revision_conflict: {
    kind: 'conflict',
    code: 'core.bots.revisionConflict',
    message: 'This Bot changed before your request completed.',
    retry: { kind: 'never' },
  },
  name_conflict: {
    kind: 'already_exists',
    code: 'core.bots.nameConflict',
    message: 'A Bot with that name already exists.',
    retry: { kind: 'never' },
  },
  invalid_input: {
    kind: 'invalid_argument',
    code: 'core.bots.invalidInput',
    message: 'Check the Bot details and try again.',
    retry: { kind: 'never' },
  },
  unknown_project: {
    kind: 'not_found',
    code: 'core.bots.unknownProject',
    message: 'The selected project is not available.',
    retry: { kind: 'never' },
  },
  default_bot_protected: {
    kind: 'failed_precondition',
    code: 'core.bots.defaultBotProtected',
    message: 'This change is not available for the default Bot.',
    retry: { kind: 'never' },
  },
  experiment_off: {
    kind: 'capability_unavailable',
    code: 'core.bots.unavailable',
    message: 'Bots are unavailable while the experiment is off.',
    retry: { kind: 'never' },
  },
  storage_failed: {
    kind: 'unavailable',
    code: 'core.bots.storageFailed',
    message: 'The Bots registry could not be read or updated.',
    retry: { kind: 'never' },
  },
  key_reused: {
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  },
  archive_in_progress: {
    kind: 'conflict',
    code: 'core.bots.archiveInProgress',
    message: 'This Bot is being archived. Try again when it finishes.',
    retry: { kind: 'never' },
  },
};

const desktopBotsHost = (
  postCreate: CoreBotsHost['postCreate'],
): CoreBotsHost => ({
  store: getBotRegistryStore(),
  visibility: { readVisibleBots, readVisibleBot, projectVisible },
  postCreate,
  deletion: {
    delete: async (botId, expectedRevision) =>
      (await import('../bots/deletion-host'))
        .getBotDeletionService()
        .delete(botId, expectedRevision),
  },
});

function botErrorReason(error: unknown): BotRegistryFailure {
  if (
    error instanceof BotRegistryError &&
    Object.prototype.hasOwnProperty.call(BOT_OPERATION_ERRORS, error.reason)
  ) {
    return error.reason;
  }
  return 'storage_failed';
}

function toBotOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof BotArchiveIncompleteError) {
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.bots.archiveIncomplete',
      message: error.message,
      details: { reason: 'archive_incomplete', steps: [...error.steps] },
      retry: { kind: 'never' },
    });
  }
  if (error instanceof BotDeleteError) return toBotDeleteOperationError(error);
  const reason = botErrorReason(error);
  if (reason === 'key_reused') {
    return new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  }
  const mapping = BOT_OPERATION_ERRORS[reason];
  // A write the store may have installed is resolved by replaying its key.
  const outcomeUnknown =
    error instanceof BotRegistryError && error.outcomeUnknown;
  return new CanopyOperationError({
    kind: mapping.kind,
    ...(mapping.code === undefined ? {} : { code: mapping.code }),
    message: mapping.message,
    details: { reason },
    retry: outcomeUnknown ? { kind: 'same_idempotency_key' } : mapping.retry,
  });
}

/** BOTS-27: a refusal of the Bot deletion owner. */
function toBotDeleteOperationError(
  error: BotDeleteError,
): CanopyOperationError {
  switch (error.reason) {
    case 'turns_running':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.turnsRunning',
        message: BOT_TURNS_RUNNING_REASON,
        details: { reason: 'turns_running' },
        retry: { kind: 'never' },
      });
    case 'tasks_incomplete':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.tasksIncomplete',
        message: error.message,
        details: { reason: 'tasks_incomplete' },
        retry: { kind: 'never' },
      });
    case 'archive_incomplete':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.bots.archiveIncomplete',
        message: error.message,
        details: { reason: 'archive_incomplete' },
        retry: { kind: 'never' },
      });
    case 'changed_meanwhile':
      return toBotOperationError(new BotRegistryError('revision_conflict'));
  }
}

function toPostCreateOperationError(error: unknown): CanopyOperationError {
  const mapped = toBotOperationError(error);
  return new CanopyOperationError(
    { ...mapped.payload, retry: { kind: 'same_idempotency_key' } },
    error,
  );
}

async function withBotErrors<Value>(
  operation: () => Promise<Value>,
): Promise<Value> {
  try {
    return await operation();
  } catch (error) {
    throw toBotOperationError(error);
  }
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function replayed(params: { readonly _meta: unknown }): unknown {
  const { _meta: metadata, ...rest } = params;
  void metadata;
  return rest;
}

/**
 * The registry receipt for a keyed write. A placement operation scopes the
 * key to itself, so one key never replays across operations; the generic
 * operations keep their unscoped receipts so stored replays still match.
 */
function botReceipt(
  context: CanopyHandlerContext,
  params: { readonly _meta: unknown },
  operation?: 'core.bots.placement.update' | 'core.bots.placement.pins.set',
): BotRegistryReceipt | undefined {
  const idempotencyKey = context.metadata.idempotencyKey;
  if (idempotencyKey === undefined) return undefined;
  const key =
    operation === undefined
      ? idempotencyKey
      : `${operation}\0${idempotencyKey}`;
  return {
    scope: hash(`${context.caller.principalId}\0${key}`),
    fingerprint: hash(stableStringify(replayed(params)) ?? 'null'),
  };
}

/** Desktop's in-process owner for the local Bot registry. */
export function createCoreBotsAdapter(
  host?: CoreBotsHost,
  desktopPostCreate: CoreBotsHost['postCreate'] = [],
): CoreBotsAdapter {
  // Resolved on first use: building the runtime must not open the registry
  // or read its path (tests and early startup compose the runtime first).
  let resolvedHost = host;
  const currentHost = (): CoreBotsHost =>
    (resolvedHost ??= desktopBotsHost(desktopPostCreate));
  const archiveService = async (): Promise<
    NonNullable<CoreBotsHost['archive']>
  > =>
    currentHost().archive ??
    (await import('../bots/archive-host')).getBotArchiveService();
  const deletionService = (): NonNullable<CoreBotsHost['deletion']> => {
    const deletion = currentHost().deletion;
    if (deletion === undefined) throw new BotRegistryError('storage_failed');
    return deletion;
  };
  const monitorService = async (): Promise<
    NonNullable<CoreBotsHost['monitors']>
  > =>
    currentHost().monitors ??
    (await import('../bots/monitors-host')).getBotMonitorService();
  // BOTS-21: monitors are read and stopped only while Bots is on, and only
  // through the slice 1 monitor service; a refusal maps to the Bot errors.
  const withMonitorErrors = <Value>(
    operation: () => Promise<Value>,
  ): Promise<Value> =>
    withBotErrors(async () => {
      const enabled = currentHost().isEnabled ?? isBotsExperimentEnabled;
      if (!enabled()) throw new BotRegistryError('experiment_off');
      try {
        return await operation();
      } catch (error) {
        if (error instanceof BotMonitorError)
          throw new BotRegistryError(
            error.reason === 'experiment_off'
              ? 'experiment_off'
              : 'storage_failed',
          );
        throw error;
      }
    });
  return {
    queries: {
      'core.bots.list': async (): Promise<BotListResult> =>
        withBotErrors(async () => ({
          bots: await currentHost().visibility.readVisibleBots(),
        })),
      'core.bots.get': async (params: BotGetParams): Promise<BotResult> =>
        withBotErrors(async () => ({
          bot: await currentHost().visibility.readVisibleBot(params.botId),
        })),
      'core.bots.archive.progress': async (
        params: BotArchiveProgressParams,
      ): Promise<BotArchiveProgressResult> =>
        withBotErrors(async () => ({
          steps: (await archiveService()).progress(params.botId),
        })),
      // A monitor of an archived, deleted or unknown Bot is not listed.
      'core.bots.monitors.list': async (): Promise<BotMonitorsListResult> =>
        withMonitorErrors(async () => {
          const service = await monitorService();
          const bots = (
            await currentHost().visibility.readVisibleBots()
          ).filter(isBotLive);
          const monitors: BotMonitorsListResult['monitors'] = [];
          for (const bot of bots)
            for (const record of await service.list(bot.botId))
              monitors.push({
                botId: record.botId,
                projectId: record.projectId,
                taskId: record.taskId,
                title: record.title,
                startedBy: record.startedBy,
                startedAt: record.startedAt,
              });
          return { monitors };
        }),
    },
    instructions: {
      'core.bots.create': (
        params: BotCreateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const input: BotCreateInput = { name: params.name };
          if (params.description !== undefined)
            input.description = params.description;
          if (params.glyph !== undefined) input.glyph = params.glyph;
          if (params.pins !== undefined) input.pins = params.pins;
          if (params.showInSidebar !== undefined)
            input.showInSidebar = params.showInSidebar;
          if (params.pinnedToTop !== undefined)
            input.pinnedToTop = params.pinnedToTop;
          const botHost = currentHost();
          const record = await botHost.store.create(
            input,
            botReceipt(context, params),
          );
          try {
            const tombstoned = botHost.store
              .snapshot()
              .some(
                (stored) =>
                  stored.botId === record.botId && stored.deletedAt !== null,
              );
            if (!tombstoned)
              for (const step of botHost.postCreate) await step(record);
          } catch (error) {
            throw toPostCreateOperationError(error);
          }
          return { bot: await botHost.visibility.projectVisible(record) };
        }),
      'core.bots.update': (
        params: BotUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const patch: BotUpdatePatch = params.patch;
          const { store, visibility } = currentHost();
          const record = await store.update(
            params.botId,
            params.expectedRevision,
            patch,
            botReceipt(context, params),
          );
          return { bot: await visibility.projectVisible(record) };
        }),
      'core.bots.pins.set': (
        params: BotSetPinsParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const { store, visibility } = currentHost();
          const record = await store.setPins(
            params.botId,
            params.expectedRevision,
            params.projectIds,
            botReceipt(context, params),
          );
          return { bot: await visibility.projectVisible(record) };
        }),
      // The person's sidebar placement (core.bots.placement.write, BOTS-08):
      // the same registry writer, with a patch that cannot name identity.
      'core.bots.placement.update': (
        params: BotPlacementUpdateParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const patch: BotUpdatePatch = params.patch;
          const { store, visibility } = currentHost();
          const record = await store.update(
            params.botId,
            params.expectedRevision,
            patch,
            botReceipt(context, params, 'core.bots.placement.update'),
          );
          return { bot: await visibility.projectVisible(record) };
        }),
      'core.bots.placement.pins.set': (
        params: BotPlacementPinsSetParams,
        context: CanopyHandlerContext,
      ): Promise<BotResult> =>
        withBotErrors(async () => {
          const { store, visibility } = currentHost();
          const record = await store.setPins(
            params.botId,
            params.expectedRevision,
            params.projectIds,
            botReceipt(context, params, 'core.bots.placement.pins.set'),
          );
          return { bot: await visibility.projectVisible(record) };
        }),
      'core.bots.delete': (params: BotDeleteParams): Promise<BotResult> =>
        // BOTS-27: the one delete owner; see bots/deletion. It converges on
        // its own, so a retry finishes or replays the delete.
        withBotErrors(async () => {
          const outcome = await deletionService().delete(
            params.botId,
            params.expectedRevision,
          );
          return { bot: outcome.bot };
        }),
      // BOTS-56: stops everything the Bot is doing first; see bots/archive.
      'core.bots.archive': (
        params: BotArchiveParams,
      ): Promise<BotArchiveResult> =>
        withBotErrors(async () => {
          const outcome = await (await archiveService()).archive(params.botId);
          return {
            bot: await currentHost().visibility.projectVisible(outcome.bot),
            steps: outcome.steps,
          };
        }),
      'core.bots.unarchive': (params: BotUnarchiveParams): Promise<BotResult> =>
        withBotErrors(async () => ({
          bot: await currentHost().visibility.projectVisible(
            await (await archiveService()).unarchive(params.botId),
          ),
        })),
      // The person's Stop monitoring on a row; the Bot must still be live.
      // An archived Bot's monitors already ended with its archive.
      'core.bots.monitors.stop': (
        params: BotMonitorStopParams,
      ): Promise<BotMonitorStopResult> =>
        withMonitorErrors(async () => {
          const bot = await currentHost().visibility.readVisibleBot(
            params.botId,
          );
          if (!isBotLive(bot)) throw new BotRegistryError('unknown_bot');
          return (await monitorService()).stop({
            botId: bot.botId,
            projectId: params.projectId,
            taskId: params.taskId,
          });
        }),
    },
  };
}
