import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { AppAdvisorWatcher } from '@canopy/desktop-shared/types';
import {
  LOCAL_WATCHER_LIMITS,
  type LocalWatcherEvent,
} from '@canopy/desktop-shared/types/local-watchers';
import type { runWatcherCommand } from './local-watcher-command';
import { watcherResultPath } from './local-watcher-paths';
import { getWorktreeAttachmentsDir } from '../lib/paths';
import { guardBotEntry, guardBotEntryPaths } from '../bots/bot-entry-guard';

interface Dependencies {
  list(): Promise<AppAdvisorWatcher[]>;
  update(
    id: string,
    mutate: (watcher: AppAdvisorWatcher) => void,
  ): Promise<AppAdvisorWatcher | undefined>;
  deliver(
    watcher: AppAdvisorWatcher,
    event: LocalWatcherEvent,
    deliveryId: string,
  ): Promise<void>;
  outputPath(watcher: AppAdvisorWatcher, attempt: number): Promise<string>;
  run: typeof runWatcherCommand;
  recover?: (
    outputPath: string,
  ) => Promise<Awaited<ReturnType<typeof runWatcherCommand>> | undefined>;
  discardOutput?: (outputPath: string) => Promise<void>;
  env?: (watcher: AppAdvisorWatcher) => NodeJS.ProcessEnv;
  validateExecutionScope?: (watcher: AppAdvisorWatcher) => Promise<boolean>;
  admitLaunch?: (watcher: AppAdvisorWatcher) => Promise<boolean>;
  modeRefusal?: (watcher: AppAdvisorWatcher) => Promise<string | null>;
}

export class LocalWatcherAggregateError extends Error {
  readonly failures: unknown[];

  constructor(message: string, failures: unknown[]) {
    super(message);
    this.name = 'LocalWatcherAggregateError';
    this.failures = failures;
  }
}

export class WatcherRecipientNotReadyError extends Error {
  constructor(readonly retryInMs = 5000) {
    super('The retained delegate recipient is not currently loaded.');
    this.name = 'WatcherRecipientNotReadyError';
  }
}

export const WATCHER_DELIVERY_ATTEMPT_LIMIT = 4;

export class WatcherPreparationError extends Error {
  declare readonly cause?: unknown;
}

export class WatcherChatGoneError extends Error {
  constructor(
    message = "The destination chat is gone. Couldn't confirm whether the message arrived.",
  ) {
    super(message);
  }
}

export function watcherDeliveryRetryDelay(attempt: number): number {
  return [5_000, 30_000, 120_000][Math.min(attempt - 1, 2)];
}

function heldSinceBy(error: WatcherRecipientNotReadyError): string | undefined {
  if (Reflect.get(error, 'outcome') !== 'held') return undefined;
  const since: unknown = Reflect.get(error, 'heldSince');
  return typeof since === 'string' ? since : new Date().toISOString();
}

type Tick = { status: 'done' | 'busy' | 'not_ready'; nextCheckInMs?: number };
const BUSY: Tick = { status: 'busy', nextCheckInMs: 1_000 };
const ab = (s: AbortSignal): Error =>
  s.reason instanceof Error
    ? s.reason
    : new DOMException('Aborted', 'AbortError');

export class LocalWatcherScheduler {
  private enabled = false;
  private scanning = false;
  private rescanRequested = false;
  private inFlight = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private generation = 0;
  constructor(private readonly deps: Dependencies) {}

  async start(): Promise<void> {
    this.enabled = true;
    await this.rescan().catch(() => undefined);
  }

  stop(): void {
    this.enabled = false;
    this.rescanRequested = false;
    this.generation++;
    for (const task of Array.from(this.inFlight.values()))
      task.controller.abort();
  }

  isRunning(id: string): boolean {
    return this.inFlight.has(id);
  }

  async cancel(id: string): Promise<void> {
    const task = this.inFlight.get(id);
    task?.controller.abort();
    await task?.done;
  }

  async drain(): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.inFlight.values(), (task) => task.done),
    );
    const failures: unknown[] = [];
    for (const result of results) {
      if (result.status !== 'rejected') continue;
      const reason: unknown = result.reason;
      failures.push(reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new LocalWatcherAggregateError(
        'Multiple watcher tasks failed.',
        failures,
      );
  }

  async handleClockTick(
    _req: { watcherIds: readonly string[]; revision: string | null },
    signal?: AbortSignal,
  ): Promise<Tick> {
    if (signal?.aborted) throw ab(signal);
    if (!this.enabled) return { status: 'not_ready' };
    const full = this.inFlight.size >= LOCAL_WATCHER_LIMITS.concurrency;
    return this.scanning || full ? BUSY : this.scan(signal);
  }

  async rescan(): Promise<void> {
    if (!this.enabled) return;
    if (this.scanning) {
      this.rescanRequested = true;
      return;
    }
    await this.scan();
  }

  private async scan(signal?: AbortSignal): Promise<Tick> {
    this.scanning = true;
    const generation = this.generation;
    const live = (): boolean => this.enabled && generation === this.generation;
    try {
      let next = Infinity;
      let [launched, deferred] = [0, false];
      const rows = await this.deps.list();
      if (signal?.aborted) throw ab(signal);
      if (!live()) return { status: 'not_ready' };
      const [now, cap] = [Date.now(), LOCAL_WATCHER_LIMITS.concurrency];
      for (const row of rows) {
        const state = row.runtimeState;
        if (
          !live() ||
          state?.kind !== 'local_watcher' ||
          state.cancellationPending !== undefined ||
          (row.status !== 'active' && row.status !== 'firing')
        )
          continue;
        const due = Date.parse(state.nextAttemptAt);
        if (due <= now) {
          if (this.inFlight.has(row.id) || this.inFlight.size >= cap) {
            deferred = true;
            continue;
          }
          const controller = new AbortController();
          const done = Promise.resolve()
            .then(() => this.advance(row, controller.signal, generation))
            .finally(() => void this.inFlight.delete(row.id));
          void done.catch(() => undefined);
          this.inFlight.set(row.id, { controller, done });
          launched += 1;
        } else if (due > now) next = Math.min(next, due);
      }
      if (!launched && deferred) return BUSY;
      const clamped = Math.min(86_400_000, Math.max(1, next - now));
      const fut = Number.isFinite(next) ? clamped : undefined;
      const ms = deferred ? Math.min(fut ?? 1_000, 1_000) : fut;
      return { status: 'done', ...(ms !== undefined && { nextCheckInMs: ms }) };
    } finally {
      this.scanning = false;
      if (this.rescanRequested) {
        this.rescanRequested = false;
        if (live() && !signal) await this.rescan();
        else if (this.enabled) void this.rescan().catch(() => undefined);
      }
    }
  }

  private async advance(
    row: AppAdvisorWatcher,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    let state = row.runtimeState;
    if (state?.kind !== 'local_watcher') return;
    const live = (): boolean =>
      !signal.aborted && this.enabled && generation === this.generation;
    if (!state.pendingDelivery) {
      let event: LocalWatcherEvent;
      if (row.target.kind === 'scheduled_wakeup') {
        event = {
          type: 'local_watcher_resolved',
          outcome: 'success',
          reason: 'scheduled_wakeup',
          attempts: 0,
          completedAt: new Date().toISOString(),
        };
      } else if (row.target.kind === 'command_watch') {
        if (
          this.deps.validateExecutionScope &&
          !(await this.deps.validateExecutionScope(row))
        ) {
          await this.commitEvent(row.id, {
            type: 'local_watcher_resolved',
            outcome: 'failure',
            reason: 'execution_scope_unavailable',
            attempts: state.attempts,
            completedAt: new Date().toISOString(),
          });
          return;
        }
        const cwd = row.target.cwd;
        const guardedOutputPath = async (attempt: number): Promise<string> => {
          const { projectId, worktreeId } = row.destination;
          const directory = join(
            getWorktreeAttachmentsDir(projectId, worktreeId),
            'watcher-output',
            row.id,
          );
          await guardBotEntry(
            (row.executionScope ?? row.destination).projectId,
            [cwd],
          );
          await guardBotEntryPaths(projectId, [directory]);
          const outputPath = await this.deps.outputPath(row, attempt);
          await guardBotEntryPaths(projectId, [
            outputPath,
            watcherResultPath(outputPath),
          ]);
          return outputPath;
        };
        let recovered:
          | Awaited<ReturnType<typeof runWatcherCommand>>
          | undefined;
        try {
          recovered =
            state.running && this.deps.recover
              ? await this.deps.recover(await guardedOutputPath(state.attempts))
              : undefined;
        } catch (error) {
          if (!live()) return;
          await this.commitEvent(row.id, {
            type: 'local_watcher_resolved',
            outcome: 'failure',
            reason: `recovery_error: ${error instanceof Error ? error.message : String(error)}`,
            attempts: state.attempts,
            completedAt: new Date().toISOString(),
          });
          return;
        }
        if (
          state.running &&
          state.attempts >= row.target.maxAttempts &&
          !recovered
        ) {
          event = {
            type: 'local_watcher_resolved',
            outcome: 'failure',
            reason: 'interrupted',
            attempts: state.attempts,
            completedAt: new Date().toISOString(),
          };
        } else {
          if (
            !recovered &&
            this.deps.admitLaunch &&
            !(await this.deps.admitLaunch(row))
          )
            return;
          if (!live()) return;
          const attempt = state.attempts + (recovered ? 0 : 1);
          let reserving = false;
          let result: Awaited<ReturnType<typeof runWatcherCommand>>;
          try {
            const outputPath = await guardedOutputPath(attempt);
            if (!live()) return;
            const modeRefusal =
              recovered || !this.deps.modeRefusal
                ? null
                : await this.deps.modeRefusal(row);
            if (!live()) return;
            if (modeRefusal !== null) {
              await this.commitEvent(row.id, {
                type: 'local_watcher_resolved',
                outcome: 'failure',
                reason: `bot_mode_refused: ${modeRefusal}`,
                attempts: state.attempts,
                completedAt: new Date().toISOString(),
              });
              return;
            }
            reserving = true;
            const started = recovered
              ? row
              : await this.deps.update(row.id, (current) => {
                  if (current.runtimeState?.kind !== 'local_watcher') return;
                  current.runtimeState.attempts++;
                  current.runtimeState.running = true;
                });
            if (
              !started ||
              started.runtimeState?.kind !== 'local_watcher' ||
              !live()
            )
              return;
            state = started.runtimeState;
            reserving = false;
            result =
              recovered ??
              (await this.deps.run({
                command: row.target.command,
                cwd: row.target.cwd,
                outputPath,
                signal,
                env: this.deps.env?.(row),
              }));
          } catch (error) {
            if (reserving || signal.aborted) throw error;
            if (!live()) return;
            event = {
              type: 'local_watcher_resolved',
              outcome: 'failure',
              reason: `capture_error: ${error instanceof Error ? error.message : String(error)}`,
              attempts: state.attempts,
              completedAt: new Date().toISOString(),
            };
            await this.commitEvent(row.id, event);
            return;
          }
          if (!live()) return;
          if (
            !result.reason &&
            result.exitCode === 1 &&
            state.attempts < row.target.maxAttempts
          ) {
            const nextAt = new Date(
              Date.now() + row.target.intervalSeconds * 1000,
            ).toISOString();
            await this.deps.update(row.id, (current) => {
              if (current.runtimeState?.kind !== 'local_watcher') return;
              current.runtimeState.running = false;
              current.runtimeState.nextAttemptAt = nextAt;
            });
            if (this.deps.discardOutput && live())
              await this.deps
                .discardOutput(await guardedOutputPath(state.attempts))
                .catch(() => undefined);
            return;
          }
          event = {
            type: 'local_watcher_resolved',
            outcome:
              !result.reason && result.exitCode === 0 ? 'success' : 'failure',
            reason:
              result.reason ??
              (result.exitCode === 0
                ? 'exit_zero'
                : result.exitCode === 1
                  ? 'max_attempts'
                  : 'exit_status'),
            attempts: state.attempts,
            completedAt: new Date().toISOString(),
            exitCode: result.exitCode,
            signal: result.signal,
            output: result.output,
          };
        }
      } else return;
      const committed = await this.commitEvent(row.id, event);
      if (!committed || committed.runtimeState?.kind !== 'local_watcher')
        return;
      row = committed;
      state = committed.runtimeState;
    }
    await this.deliverPending(row, signal, generation);
  }

  private async deliverPending(
    row: AppAdvisorWatcher,
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    const state = row.runtimeState;
    if (state?.kind !== 'local_watcher') return;
    const live = (): boolean =>
      !signal.aborted && this.enabled && generation === this.generation;
    if (!live() || !state.pendingDelivery) return;
    const pending = state.pendingDelivery;
    const deliveryAttempt = pending.attempts + 1;
    const saved = await this.deps.update(row.id, (current) => {
      const currentState = current.runtimeState;
      if (
        currentState?.kind !== 'local_watcher' ||
        !currentState.pendingDelivery
      )
        return;
      currentState.pendingDelivery.attempts = deliveryAttempt;
      currentState.nextAttemptAt = new Date(
        Date.now() + watcherDeliveryRetryDelay(deliveryAttempt),
      ).toISOString();
    });
    const savedState = saved?.runtimeState;
    if (
      !saved ||
      !live() ||
      savedState?.kind !== 'local_watcher' ||
      !savedState.pendingDelivery
    )
      return;
    try {
      await this.deps.deliver(
        saved,
        savedState.pendingDelivery.event,
        savedState.pendingDelivery.eventId,
      );
      if (!live()) return;
      await this.deps.update(row.id, (current) => {
        if (current.runtimeState?.kind !== 'local_watcher') return;
        current.status = 'fired';
        current.firedAt = new Date().toISOString();
        delete current.deliveryError;
      });
    } catch (error) {
      if (!live()) return;
      if (error instanceof WatcherRecipientNotReadyError) {
        const heldSince = heldSinceBy(error);
        await this.deps.update(row.id, (current) => {
          const currentState = current.runtimeState;
          if (
            currentState?.kind !== 'local_watcher' ||
            currentState.pendingDelivery?.eventId !== pending.eventId
          )
            return;
          currentState.pendingDelivery.attempts = pending.attempts;
          currentState.nextAttemptAt = new Date(
            Date.now() + error.retryInMs,
          ).toISOString();
          if (heldSince === undefined) delete current.deliveryError;
          else {
            current.deliveryError = error.message;
            currentState.pendingDelivery.heldSince ??= heldSince;
          }
        });
        return;
      }
      await this.deps.update(row.id, (current) => {
        if (current.runtimeState?.kind !== 'local_watcher') return;
        current.deliveryError =
          error instanceof Error ? error.message : String(error);
        if (
          error instanceof WatcherChatGoneError ||
          (!(error instanceof WatcherPreparationError) &&
            deliveryAttempt >= WATCHER_DELIVERY_ATTEMPT_LIMIT)
        ) {
          current.status = 'delivery_failed';
          current.failureKind = 'delivery';
          if (error instanceof WatcherChatGoneError)
            delete current.runtimeState.pendingDelivery;
          current.firedAt = new Date().toISOString();
        }
      });
    }
  }

  private commitEvent(
    id: string,
    event: LocalWatcherEvent,
  ): Promise<AppAdvisorWatcher | undefined> {
    return this.deps.update(id, (current) => {
      if (current.runtimeState?.kind !== 'local_watcher') return;
      current.status = 'firing';
      current.runtimeState.running = false;
      current.runtimeState.nextAttemptAt = new Date().toISOString();
      current.runtimeState.pendingDelivery = {
        eventId: randomUUID(),
        attempts: 0,
        event,
      };
    });
  }
}
