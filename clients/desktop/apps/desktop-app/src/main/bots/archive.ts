import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  BotArchiveActivityKind,
  BotArchiveStep,
  BotRecord,
} from '@canopy/protocol/canopy-core';
import {
  BotRegistryError,
  botArchiveLifecycle,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';

/** How long one stop, count or release may take before the archive gives up. */
export const BOT_ARCHIVE_STEP_TIMEOUT_MS = 30_000;

/** The Bot an archive stops. */
export interface BotArchiveTarget {
  readonly botId: BotId;
  /** The Bot's internal project, where all its chats live. */
  readonly projectId: string;
}

/**
 * One kind of activity, for one archive attempt. `count` answers how much of
 * it can still run or start now; holds this attempt placed itself (a frozen
 * queue, schedules it turned off) do not count. `commit` makes those holds
 * final once the Bot is archived; `rollback` undoes them after a failure.
 *
 * A `stop` that times out keeps running: the archive cannot cancel it. Once
 * the attempt's signal is aborted (before any rollback) a stop makes no
 * further change, and `rollback` also undoes a change it makes after that.
 */
export interface BotActivityStop {
  readonly kind: BotArchiveActivityKind;
  count(): Promise<number>;
  stop(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/** How one archive attempt runs. */
export interface BotArchiveOptions {
  /**
   * BOTS-27 (D6): a delete's archive. A Bot with a running turn is refused
   * before anything is stopped (the turns check runs first, after the Bot
   * stopped admitting new work), instead of having its turns stopped.
   */
  readonly refuseRunningTurns?: boolean;
}

/** The step reason of an archive refused because the Bot has running turns. */
export const BOT_TURNS_RUNNING_REASON =
  'The Bot has running chats. Wait for them to finish, then try again.';

/** Thrown by the running-turns check of a delete's archive. */
export class BotTurnsRunningError extends Error {
  constructor() {
    super(BOT_TURNS_RUNNING_REASON);
    this.name = 'BotTurnsRunningError';
  }
}

/** Whether an archive failed only because the Bot had running turns. */
export function isBotTurnsRunningRefusal(error: unknown): boolean {
  return (
    error instanceof BotArchiveIncompleteError &&
    error.steps.some((step) => step.reason === BOT_TURNS_RUNNING_REASON)
  );
}

export interface BotArchiveDependencies {
  readonly store: Pick<
    BotRegistryStore,
    'load' | 'snapshot' | 'setArchiveState'
  >;
  /**
   * The stops for one attempt, in the order they run. `signal` is aborted
   * when the attempt fails, before the rollbacks run.
   */
  readonly beginStops: (
    target: BotArchiveTarget,
    signal: AbortSignal,
    options: BotArchiveOptions,
  ) => BotActivityStop[];
  readonly log: (message: string, error?: unknown) => void;
  readonly timeoutMs?: number;
  /** The Bots Labs gate; every operation is refused while it is off. */
  readonly isEnabled?: () => boolean;
}

export interface BotArchiveOutcome {
  readonly bot: BotRecord;
  readonly steps: BotArchiveStep[];
}

export type BotArchiveProgressListener = (
  botId: BotId,
  steps: readonly BotArchiveStep[],
) => void;

export interface BotArchiveService {
  /**
   * Stop everything the custom Bot is doing, then archive it. While it runs
   * the Bot is `archiving` and starts nothing new. If any stop fails or
   * times out, the Bot goes back to active and this rejects with
   * {@link BotArchiveIncompleteError}. Converges: an archived Bot is returned
   * as is, and a second call during an archive joins it (with that
   * archive's options).
   */
  archive(
    botId: string,
    options?: BotArchiveOptions,
  ): Promise<BotArchiveOutcome>;
  /**
   * Bring an archived Bot back. Its schedules stay off; the person turns
   * them back on. An active Bot is returned as is; refused while an archive
   * of it runs.
   */
  unarchive(botId: string): Promise<BotRecord>;
  /** The running archive's steps, or null when none runs for this Bot. */
  progress(botId: string): BotArchiveStep[] | null;
  onProgress(listener: BotArchiveProgressListener): () => void;
  /**
   * At startup: every Bot left `archiving` by a quit or crash goes back to
   * active, as a failed archive would. Returns their IDs.
   */
  recoverInterrupted(): Promise<BotId[]>;
}

/** An archive stopped before the Bot was archived; `steps` says what is still running. */
export class BotArchiveIncompleteError extends Error {
  constructor(readonly steps: readonly BotArchiveStep[]) {
    super(describeIncomplete(steps));
    this.name = 'BotArchiveIncompleteError';
  }
}

const KIND_LABELS: Record<BotArchiveActivityKind, string> = {
  schedules: 'schedules',
  workflow_runs: 'workflow runs',
  turns: 'running chats',
  queued_messages: 'queued messages',
  watchers: 'watchers and wakeups',
};

function describeIncomplete(steps: readonly BotArchiveStep[]): string {
  const failed = steps.filter((step) => step.status === 'failed');
  const details = failed.map(
    (step) =>
      `${KIND_LABELS[step.kind]}: ${step.reason ?? 'could not be stopped'}`,
  );
  return `The Bot was not archived because some of its activity could not be stopped. ${details.join(' ')}`.trim();
}

class StepTimeoutError extends Error {}

function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new StepTimeoutError()), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

const COULD_NOT_STOP = 'Could not be stopped.';
const SAVE_FAILED =
  'Everything stopped, but the Bot could not be saved as archived.';

function reasonFor(error: unknown, timeoutMs: number): string {
  if (error instanceof StepTimeoutError)
    return `Did not stop within ${Math.round(timeoutMs / 1000)} seconds.`;
  const message = error instanceof Error ? error.message.trim() : '';
  return (message || COULD_NOT_STOP).slice(0, 500);
}

function stillRunning(count: number): string {
  return count === 1
    ? '1 is still running after the stop.'
    : `${count} are still running after the stop.`;
}

/** The step reasons this module writes itself, which name no host detail. */
const FIXED_REASON =
  /^(?:The Bot has running chats\. Wait for them to finish, then try again\.|1 is still running after the stop\.|\d+ are still running after the stop\.|Did not stop within \d+ seconds\.)$/;

/** Said instead of a raw error, which can name a host path. */
const REMOTE_FAILED_REASONS: Record<BotArchiveActivityKind, string> = {
  schedules: 'Could not turn them off. The details are in the app log.',
  workflow_runs: 'Could not stop them. The details are in the app log.',
  turns: 'Could not stop them. The details are in the app log.',
  queued_messages: 'Could not clear them. The details are in the app log.',
  watchers: 'Could not clear them. The details are in the app log.',
};

/**
 * A step as a Remote Control controller reads it (CAN-8299): a reason this
 * module wrote itself is kept, and a raw error is replaced with a fixed
 * sentence for the step, so no host path leaves the computer. The raw error
 * stays in the host log.
 */
export function remoteBotArchiveStep(step: BotArchiveStep): BotArchiveStep {
  if (
    step.reason === null ||
    step.reason === COULD_NOT_STOP ||
    step.reason === SAVE_FAILED ||
    FIXED_REASON.test(step.reason)
  )
    return step;
  return { ...step, reason: REMOTE_FAILED_REASONS[step.kind] };
}

/** The archive refusal sentence over Remote Control, with remote-safe reasons. */
export function describeRemoteBotArchiveIncomplete(
  steps: readonly BotArchiveStep[],
): string {
  return describeIncomplete(steps.map(remoteBotArchiveStep));
}

function customBotId(botId: string): Exclude<BotId, typeof APP_ADVISOR_BOT_ID> {
  if (!isBotId(botId)) throw new BotRegistryError('invalid_input');
  if (botId === APP_ADVISOR_BOT_ID)
    throw new BotRegistryError('default_bot_protected');
  return botId;
}

export function createBotArchiveService(
  dependencies: BotArchiveDependencies,
): BotArchiveService {
  const timeoutMs = dependencies.timeoutMs ?? BOT_ARCHIVE_STEP_TIMEOUT_MS;
  const running = new Map<BotId, Promise<BotArchiveOutcome>>();
  const progress = new Map<BotId, BotArchiveStep[]>();
  const listeners = new Set<BotArchiveProgressListener>();

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {
      // Logging never changes an archive's outcome.
    }
  }

  function publish(botId: BotId, steps: BotArchiveStep[]): void {
    progress.set(botId, steps);
    const copy = steps.map((step) => ({ ...step }));
    for (const listener of [...listeners]) {
      try {
        listener(botId, copy);
      } catch (error) {
        log('A Bot archive progress listener failed', error);
      }
    }
  }

  function requireEnabled(): void {
    if (dependencies.isEnabled?.() === false)
      throw new BotRegistryError('experiment_off');
  }

  async function current(botId: BotId): Promise<BotRecord> {
    requireEnabled();
    await dependencies.store.load();
    const record = dependencies.store
      .snapshot()
      .find((candidate) => candidate.botId === botId);
    if (record === undefined || record.deletedAt !== null)
      throw new BotRegistryError('unknown_bot');
    return record;
  }

  async function runArchive(
    botId: BotId,
    options: BotArchiveOptions,
  ): Promise<BotArchiveOutcome> {
    const record = await current(botId);
    const lifecycle = botArchiveLifecycle(record);
    if (lifecycle === 'archived') return { bot: record, steps: [] };
    // An `archiving` Bot with no running attempt (its rollback write failed)
    // is resumed: it already refuses new work.
    if (lifecycle === 'active')
      await dependencies.store.setArchiveState(botId, 'active', 'archiving');

    const target: BotArchiveTarget = {
      botId,
      projectId: projectIdForBotId(botId),
    };
    const attempt = new AbortController();
    const stops = dependencies.beginStops(target, attempt.signal, options);
    const steps: BotArchiveStep[] = stops.map((stop) => ({
      kind: stop.kind,
      status: 'pending',
      found: 0,
      remaining: 0,
      reason: null,
    }));
    const update = (index: number, step: Partial<BotArchiveStep>): void => {
      steps[index] = { ...steps[index], ...step };
      publish(botId, steps);
    };
    publish(botId, steps);

    let failed = false;
    for (const [index, stop] of stops.entries()) {
      update(index, { status: 'stopping' });
      try {
        const found = await bounded(stop.count(), timeoutMs);
        update(index, { found, remaining: found });
        await bounded(stop.stop(), timeoutMs);
        const remaining = await bounded(stop.count(), timeoutMs);
        if (remaining > 0) {
          update(index, {
            status: 'failed',
            remaining,
            reason: stillRunning(remaining),
          });
          failed = true;
          break;
        }
        update(index, { status: 'stopped', remaining: 0 });
      } catch (error) {
        log(`Could not stop a Bot's ${stop.kind}`, error);
        update(index, {
          status: 'failed',
          reason: reasonFor(error, timeoutMs),
        });
        failed = true;
        break;
      }
    }

    // Nothing may have started again behind an earlier step.
    if (!failed) {
      for (const [index, stop] of stops.entries()) {
        try {
          const remaining = await bounded(stop.count(), timeoutMs);
          if (remaining === 0) continue;
          update(index, {
            status: 'failed',
            remaining,
            reason: stillRunning(remaining),
          });
        } catch (error) {
          log(`Could not recount a Bot's ${stop.kind}`, error);
          update(index, {
            status: 'failed',
            reason: reasonFor(error, timeoutMs),
          });
        }
        failed = true;
      }
    }

    let archived: BotRecord | undefined;
    if (!failed) {
      try {
        archived = await dependencies.store.setArchiveState(
          botId,
          'archiving',
          'archived',
        );
      } catch (error) {
        log('Could not record a Bot as archived', error);
        const last = steps.length - 1;
        if (last >= 0)
          update(last, {
            status: 'failed',
            reason: SAVE_FAILED,
          });
        failed = true;
      }
    }

    if (archived !== undefined) {
      for (const stop of stops) {
        try {
          await bounded(stop.commit(), timeoutMs);
        } catch (error) {
          // The Bot is archived and refuses all new work; a hold that could
          // not be made final starts nothing.
          log(`Could not finish clearing a Bot's ${stop.kind}`, error);
        }
      }
      return { bot: archived, steps: steps.map((step) => ({ ...step })) };
    }

    // A stop that timed out may still be running; from here it changes nothing.
    attempt.abort();
    for (const stop of [...stops].reverse()) {
      try {
        await bounded(stop.rollback(), timeoutMs);
      } catch (error) {
        log(
          `Could not restore a Bot's ${stop.kind} after a failed archive`,
          error,
        );
      }
    }
    try {
      await dependencies.store.setArchiveState(botId, 'archiving', 'active');
    } catch (error) {
      // Still `archiving`: it refuses all new work, and startup recovery or
      // the next archive settles it.
      log('Could not return a Bot to active after a failed archive', error);
    }
    throw new BotArchiveIncompleteError(steps.map((step) => ({ ...step })));
  }

  return {
    // Async so a refusal rejects; everything before the first await runs
    // synchronously, so a concurrent call always finds the running attempt.
    async archive(
      botId: string,
      options: BotArchiveOptions = {},
    ): Promise<BotArchiveOutcome> {
      requireEnabled();
      const id = customBotId(botId);
      const existing = running.get(id);
      if (existing !== undefined) return existing;
      const attempt = runArchive(id, options).finally(() => {
        running.delete(id);
        progress.delete(id);
      });
      running.set(id, attempt);
      return attempt;
    },
    async unarchive(botId: string): Promise<BotRecord> {
      const id = customBotId(botId);
      if (running.has(id)) throw new BotRegistryError('archive_in_progress');
      const record = await current(id);
      const lifecycle = botArchiveLifecycle(record);
      if (lifecycle === 'active') return record;
      return dependencies.store.setArchiveState(id, lifecycle, 'active');
    },
    progress(botId: string): BotArchiveStep[] | null {
      requireEnabled();
      if (!isBotId(botId)) return null;
      const steps = progress.get(botId);
      return steps === undefined ? null : steps.map((step) => ({ ...step }));
    },
    onProgress(listener: BotArchiveProgressListener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    async recoverInterrupted(): Promise<BotId[]> {
      if (dependencies.isEnabled?.() === false) return [];
      await dependencies.store.load();
      const recovered: BotId[] = [];
      for (const record of dependencies.store.snapshot()) {
        if (
          record.deletedAt !== null ||
          botArchiveLifecycle(record) !== 'archiving' ||
          running.has(record.botId)
        )
          continue;
        try {
          await dependencies.store.setArchiveState(
            record.botId,
            'archiving',
            'active',
          );
          recovered.push(record.botId);
          log(
            'A Bot archive was interrupted; the Bot is active again and the schedules it turned off stay off',
          );
        } catch (error) {
          log('Could not return an interrupted Bot archive to active', error);
        }
      }
      return recovered;
    },
  };
}
