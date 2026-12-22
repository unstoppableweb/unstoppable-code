import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createBotArchiveService,
  type BotActivityStop,
  type BotArchiveOptions,
  type BotArchiveTarget,
} from '@canopy/core-runtime/node/bots/archive';
import { createCoreBotsArchiveModule } from '@canopy/core-runtime/node/bots/archive-module';
import { createBotDeletionService } from '@canopy/core-runtime/node/bots/deletion';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type {
  WorkerPipelineOwnerRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type { BotShareHandlers } from '@canopy/core-runtime/node/bots/share/handlers';
import type { BotShareCall } from '@canopy/core-runtime/node/bots/share/module';
import type { BotShareStopResponse } from '@canopy/protocol/bots/share-desktop';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_OWNER_SCOPE = 'core:bots';
const BOT_ARCHIVE_DEADLINE_MS = 30_000;
/**
 * A delete's share calls (CAN-9594) wait in main's per-Bot share queue
 * behind a running Share or Update, then reach the cloud.
 */
const BOT_DELETE_SHARE_DEADLINE_MS = 60_000;

/** The order of stops for a plain archive (no refuseRunningTurns). */
const ARCHIVE_STOP_KINDS = [
  'schedules',
  'workflow_runs',
  'queued_messages',
  'turns',
  'watchers',
] as const;

/** The order of stops for a delete's archive (refuseRunningTurns=true). */
const DELETE_STOP_KINDS = [
  'turns',
  'schedules',
  'workflow_runs',
  'queued_messages',
  'turns',
  'watchers',
] as const;

export interface DaemonBotsArchiveModuleOptions {
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly ownerRequestDeadlineMs?: number;
  /**
   * CAN-9910: the daemon's own share queue, where the daemon serves sharing
   * (`bots-share-writes.ts`). A delete then stops the share here, not in
   * main, and an archive asked to stop sharing stops it first in the same
   * queue. Without it, a delete's share steps go to main's queue.
   */
  readonly share?: Pick<
    BotShareHandlers<BotShareCall>,
    'takeDeleteAcceptance' | 'stopForDelete' | 'stopThenRun'
  >;
  /**
   * Removes the Bot's work record (`bot-work/{botId}.json`) once its other
   * files are gone. The daemon is that record's only writer, so it removes
   * it here, never main.
   */
  readonly removeBotWork?: (botId: BotId) => Promise<void>;
}

async function raiseOwner(
  owner: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'> | undefined,
  request: WorkerPipelineOwnerRequest,
  deadlineMs: number,
): Promise<WorkerPipelineOwnerResult> {
  if (!owner || !owner.ownerSubscribed()) {
    throw new PipelineHostUnavailableError();
  }
  let settlement: Awaited<
    ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
  >;
  try {
    settlement = await owner.broker.raiseOwner(
      {
        requestId: randomUUID(),
        executionId: BOT_OWNER_SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request,
      },
      AbortSignal.timeout(deadlineMs),
    );
  } catch (error) {
    if (!owner.ownerSubscribed()) {
      throw new PipelineHostUnavailableError();
    }
    throw error;
  }
  if (settlement.result.status !== 'owner') {
    const message =
      settlement.result.status === 'failure' && settlement.result.message
        ? settlement.result.message
        : `Desktop owner failed request ${request.action}.`;
    throw new Error(message);
  }
  return settlement.result.value;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Core-daemon Bot archive, unarchive, archive-progress and delete module
 * (CAN-9910, Slice B3b). Shares B1's registry store and routes activity-stop
 * callbacks and delete dependencies to Electron main via
 * `worker.pipeline.hostRequests` in scope `core:bots`.
 */
export function createDaemonBotsArchiveModule(
  options: DaemonBotsArchiveModuleOptions,
): RuntimeModule {
  const deadlineMs = options.ownerRequestDeadlineMs ?? BOT_ARCHIVE_DEADLINE_MS;
  const shareDeadlineMs =
    options.ownerRequestDeadlineMs ?? BOT_DELETE_SHARE_DEADLINE_MS;
  const owner = options.owner;
  const store = options.botsBundle.core.store;
  const gate = options.botsBundle.gate;
  const isEnabled = gate.isEnabled;

  /** One activity-stop step in main; resolves the live count for `count`. */
  async function stopStep(
    botId: BotId,
    step: Extract<
      WorkerPipelineOwnerRequest,
      { action: 'owner.bots.archive.stops' }
    >['step'],
    index: number,
    refuseRunningTurns?: boolean,
  ): Promise<number> {
    const result = await raiseOwner(
      owner,
      {
        action: 'owner.bots.archive.stops',
        botId,
        step,
        index,
        ...(refuseRunningTurns === undefined ? {} : { refuseRunningTurns }),
      },
      deadlineMs,
    );
    if (result.kind !== 'bots.archive.stops') {
      throw new Error(
        'Unexpected owner response for owner.bots.archive.stops.',
      );
    }
    return result.count;
  }

  function beginStops(
    target: BotArchiveTarget,
    signal: AbortSignal,
    archiveOptions: BotArchiveOptions,
  ): BotActivityStop[] {
    if (!owner) return [];
    const botId = target.botId;
    const end = (): void => {
      void stopStep(botId, 'end', 0).catch(() => undefined);
    };

    // Fire async init to main; proxy stops await it before calling their method.
    const initialized = stopStep(
      botId,
      'begin',
      0,
      archiveOptions.refuseRunningTurns,
    );

    // On abort (failure path), release main's stops.
    signal.addEventListener('abort', end, { once: true });

    const kinds =
      archiveOptions.refuseRunningTurns === true
        ? DELETE_STOP_KINDS
        : ARCHIVE_STOP_KINDS;

    return kinds.map((kind, index): BotActivityStop => {
      const step = async (
        name: 'count' | 'stop' | 'commit' | 'rollback',
      ): Promise<number> => {
        await initialized;
        return stopStep(botId, name, index);
      };
      return {
        kind,
        count: () => step('count'),
        stop: async () => {
          await step('stop');
        },
        commit: async () => {
          await step('commit');
          // After the last commit (success path), release main's stops.
          if (index === kinds.length - 1) end();
        },
        rollback: async () => {
          await step('rollback');
        },
      };
    });
  }

  const archiveService = createBotArchiveService({
    store,
    beginStops,
    isEnabled,
    log: () => undefined,
  });

  // Startup recovery returns interrupted archives to active. The shared Labs
  // gate starts closed until its first refresh, so read the gate first; while
  // Bots is off, recovery waits and runs before the first call once it is on.
  let recovered = false;
  let recovery: Promise<void> | null = null;
  const recoverWhenEnabled = (): Promise<void> => {
    if (recovered) return Promise.resolve();
    return (recovery ??= (async () => {
      try {
        if (!(await gate.refresh())) return;
        await archiveService.recoverInterrupted();
        recovered = true;
      } catch {
        // Retried before the next call.
      } finally {
        recovery = null;
      }
    })());
  };
  void recoverWhenEnabled();

  /** One deletion step in main, on the Bot's own project only. */
  async function deleteStep(
    botId: BotId,
    call: Extract<
      WorkerPipelineOwnerRequest,
      { action: 'owner.bots.delete.host' }
    >['call'],
    extra: {
      readonly entryId?: string;
      readonly reason?: string;
      readonly acceptUnreadable?: boolean;
    } = {},
  ): Promise<
    Extract<WorkerPipelineOwnerResult, { kind: 'bots.delete.host' }>['value']
  > {
    const result = await raiseOwner(
      owner,
      { action: 'owner.bots.delete.host', botId, call, ...extra },
      call === 'takeDeleteAcceptance' || call === 'stopForDelete'
        ? shareDeadlineMs
        : deadlineMs,
    );
    if (result.kind !== 'bots.delete.host') {
      throw new Error('Unexpected owner response for owner.bots.delete.host.');
    }
    return result.value;
  }
  const botOf = (projectId: string): BotId => {
    const botId = botIdForProjectId(projectId);
    if (botId === null) throw new Error('Not a Bot project.');
    return botId;
  };
  const answer = <T>(value: unknown, guard: (v: unknown) => v is T): T => {
    if (!guard(value)) throw new Error('Unexpected owner deletion answer.');
    return value;
  };
  const isCount = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0;
  const isNames = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((name) => typeof name === 'string');

  // The answer schema already holds it to these two shapes.
  const isStop = (v: unknown): v is BotShareStopResponse =>
    typeof v === 'object' &&
    v !== null &&
    'ok' in v &&
    (v.ok === true ||
      (v.ok === false &&
        'reason' in v &&
        typeof v.reason === 'string' &&
        'message' in v &&
        typeof v.message === 'string'));

  const localShare = options.share;
  const deletionService = createBotDeletionService({
    store,
    archive: archiveService,
    // CAN-9594: the Bot's share, in the daemon's own share queue when it
    // serves sharing (CAN-9910), else in main's. A failed call refuses the
    // delete (see the deletion owner's `stopShare`).
    share: localShare
      ? {
          takeDeleteAcceptance: (botId: BotId): Promise<boolean> =>
            localShare.takeDeleteAcceptance(botId),
          stopForDelete: (
            botId: BotId,
            acceptUnreadable: boolean,
          ): Promise<BotShareStopResponse> =>
            localShare.stopForDelete(botId, acceptUnreadable),
          // The daemon serves no restore (see below).
          runIfUnshared: (): Promise<boolean> =>
            Promise.reject(new Error('core-daemon serves no Bot restore.')),
        }
      : {
          takeDeleteAcceptance: async (botId: BotId): Promise<boolean> =>
            answer(
              await deleteStep(botId, 'takeDeleteAcceptance'),
              (v): v is boolean => typeof v === 'boolean',
            ),
          stopForDelete: async (
            botId: BotId,
            acceptUnreadable: boolean,
          ): Promise<BotShareStopResponse> =>
            answer(
              await deleteStep(botId, 'stopForDelete', { acceptUnreadable }),
              isStop,
            ),
          // Only a restore's undo asks, and the daemon serves no restore. Were
          // it to, the undo logs this and the Bot stays restored: no tombstone
          // is written back outside main's share queue.
          runIfUnshared: (): Promise<boolean> =>
            Promise.reject(new Error('core-daemon serves no Bot restore.')),
        },
    hasRunningTurns: async (projectId) =>
      answer(
        await deleteStep(botOf(projectId), 'hasRunningTurns'),
        (v): v is boolean => typeof v === 'boolean',
      ),
    listTasks: async (projectId) =>
      answer(await deleteStep(botOf(projectId), 'listTasks'), isNames),
    archiveTask: async (projectId, entryId) => {
      await deleteStep(botOf(projectId), 'archiveTask', { entryId });
    },
    tombstone: (botId, expectedRevision) => {
      const key = `bots.delete:${botId}:${expectedRevision}`;
      return store.delete(botId, expectedRevision, {
        scope: sha256(`daemon:bot-deletion\0${key}`),
        fingerprint: sha256(key),
      });
    },
    markSchedulesDeleted: async (botId, reason) =>
      answer(
        await deleteStep(botId, 'markSchedulesDeleted', { reason }),
        isNames,
      ),
    clearSchedulesDeletedReason: async (botId) => {
      await deleteStep(botId, 'clearSchedulesDeletedReason');
    },
    countArchivedEntries: async (projectId) =>
      answer(
        await deleteStep(botOf(projectId), 'countArchivedEntries'),
        isCount,
      ),
    retentionDays: async (projectId) =>
      answer(await deleteStep(botOf(projectId), 'retentionDays'), isCount),
    removeBotFiles: async (botId) => {
      await deleteStep(botId, 'removeBotFiles');
      await options.removeBotWork?.(botId);
    },
    isEnabled,
    log: () => undefined,
  });

  return createCoreBotsArchiveModule({
    archiveService,
    deletionService,
    refreshEnabled: gate.refresh,
    projectVisible: (record) =>
      options.botsBundle.core.visibility.projectVisible(record),
    ready: recoverWhenEnabled,
    ...(localShare && {
      stopShareThenRun: (botId, run) => localShare.stopThenRun(botId, run),
    }),
  });
}
