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
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  BotRegistryError,
  botArchiveLifecycle,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';

export const BOT_ARCHIVE_STEP_TIMEOUT_MS = 30_000;

export interface BotArchiveTarget {
  readonly botId: BotId;
  readonly projectId: string;
}

export interface BotActivityStop {
  readonly kind: BotArchiveActivityKind;
  count(): Promise<number>;
  stop(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface BotArchiveOptions {
  readonly refuseRunningTurns?: boolean;
}

export const BOT_TURNS_RUNNING_REASON =
  'The Bot has running chats. Wait for them to finish, then try again.';

export class BotTurnsRunningError extends Error {
  constructor() {
    super(BOT_TURNS_RUNNING_REASON);
    this.name = 'BotTurnsRunningError';
  }
}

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
  readonly beginStops: (
    target: BotArchiveTarget,
    signal: AbortSignal,
    options: BotArchiveOptions,
  ) => BotActivityStop[];
  readonly discardQueuedMessages?: (
    target: BotArchiveTarget,
    assertWanted: () => Promise<void>,
  ) => Promise<void>;
  readonly log: (message: string, error?: unknown) => void;
  readonly timeoutMs?: number;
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
  archive(
    botId: string,
    options?: BotArchiveOptions,
  ): Promise<BotArchiveOutcome>;
  unarchive(botId: string): Promise<BotRecord>;
  reactivate<T>(botId: string, reactivate: () => Promise<T>): Promise<T>;
  progress(botId: string): BotArchiveStep[] | null;
  onProgress(listener: BotArchiveProgressListener): () => void;
  recoverInterrupted(): Promise<BotId[]>;
}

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

function discardTimedOut(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      'The queued messages of this Bot could not be cleared in time. Try again.',
    details: { reason: 'queue_discard_timeout' },
    retry: { kind: 'same_request' },
  });
}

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

const FIXED_REASON =
  /^(?:The Bot has running chats\. Wait for them to finish, then try again\.|1 is still running after the stop\.|\d+ are still running after the stop\.|Did not stop within \d+ seconds\.)$/;

const REMOTE_FAILED_REASONS: Record<BotArchiveActivityKind, string> = {
  schedules: 'Could not turn them off. The details are in the app log.',
  workflow_runs: 'Could not stop them. The details are in the app log.',
  turns: 'Could not stop them. The details are in the app log.',
  queued_messages: 'Could not clear them. The details are in the app log.',
  watchers: 'Could not clear them. The details are in the app log.',
};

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
  const reactivating = new Map<BotId, Promise<unknown>>();
  const reactivationsAsked = new Map<BotId, Set<Promise<unknown>>>();
  const progress = new Map<BotId, BotArchiveStep[]>();
  const listeners = new Set<BotArchiveProgressListener>();

  function log(message: string, error?: unknown): void {
    try {
      dependencies.log(message, error);
    } catch {}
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

  function askReactivation<T>(
    botId: BotId,
    answer: () => Promise<T>,
  ): Promise<T> {
    const asked = reactivationsAsked.get(botId) ?? new Set<Promise<unknown>>();
    reactivationsAsked.set(botId, asked);
    const answered = answer();
    asked.add(answered);
    const forget = (): void => {
      asked.delete(answered);
      if (asked.size === 0 && reactivationsAsked.get(botId) === asked)
        reactivationsAsked.delete(botId);
    };
    void answered.then(forget, forget);
    return answered;
  }

  async function reactivationEnded(botId: BotId): Promise<void> {
    for (
      let earlier = reactivating.get(botId);
      earlier;
      earlier = reactivating.get(botId)
    )
      await bounded(earlier, timeoutMs).catch(() => {
        throw new BotRegistryError('archive_in_progress');
      });
  }

  async function isPutAway(botId: BotId): Promise<boolean> {
    await dependencies.store.load();
    const record = dependencies.store
      .snapshot()
      .find((candidate) => candidate.botId === botId);
    return (
      record !== undefined &&
      (record.deletedAt !== null || botArchiveLifecycle(record) === 'archived')
    );
  }

  async function reactivateBot<T>(
    botId: BotId,
    reactivate: () => Promise<T>,
    alreadyDone?: () => Promise<T | undefined>,
  ): Promise<T> {
    do {
      await reactivationEnded(botId);
      const done = await alreadyDone?.();
      if (done !== undefined) return done;
    } while (reactivating.has(botId));
    if (running.has(botId)) throw new BotRegistryError('archive_in_progress');
    let gaveUp = false;
    const assertWanted = async (): Promise<void> => {
      if (gaveUp || !(await isPutAway(botId)) || gaveUp)
        throw new BotRegistryError('archive_in_progress');
    };
    const discard = Promise.resolve(
      dependencies.discardQueuedMessages?.(
        { botId, projectId: projectIdForBotId(botId) },
        assertWanted,
      ),
    );
    const reactivated = bounded(discard, timeoutMs).then(
      reactivate,
      (error: unknown) => {
        gaveUp = true;
        throw error instanceof StepTimeoutError ? discardTimedOut() : error;
      },
    );
    const ended = Promise.allSettled([discard, reactivated]);
    reactivating.set(botId, ended);
    void ended.then(() => {
      if (reactivating.get(botId) === ended) reactivating.delete(botId);
    });
    return reactivated;
  }

  async function runArchive(
    botId: BotId,
    options: BotArchiveOptions,
  ): Promise<BotArchiveOutcome> {
    const askedBefore = reactivationsAsked.get(botId);
    if (askedBefore)
      await bounded(Promise.allSettled([...askedBefore]), timeoutMs).catch(
        () => {
          throw new BotRegistryError('archive_in_progress');
        },
      );
    await reactivationEnded(botId);
    const record = await current(botId);
    const lifecycle = botArchiveLifecycle(record);
    if (lifecycle === 'archived') return { bot: record, steps: [] };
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
          log(`Could not finish clearing a Bot's ${stop.kind}`, error);
        }
      }
      return { bot: archived, steps: steps.map((step) => ({ ...step })) };
    }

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
      log('Could not return a Bot to active after a failed archive', error);
    }
    throw new BotArchiveIncompleteError(steps.map((step) => ({ ...step })));
  }

  return {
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
      return askReactivation(id, async () => {
        const record = await current(id);
        const lifecycle = botArchiveLifecycle(record);
        if (lifecycle === 'active') return record;
        if (lifecycle === 'archiving')
          return dependencies.store.setArchiveState(id, lifecycle, 'active');
        return reactivateBot(
          id,
          () => dependencies.store.setArchiveState(id, 'archived', 'active'),
          async () => {
            const now = await current(id);
            return botArchiveLifecycle(now) === 'active' ? now : undefined;
          },
        );
      });
    },
    async reactivate<T>(
      botId: string,
      reactivate: () => Promise<T>,
    ): Promise<T> {
      requireEnabled();
      const id = customBotId(botId);
      return askReactivation(id, () => reactivateBot(id, reactivate));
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
