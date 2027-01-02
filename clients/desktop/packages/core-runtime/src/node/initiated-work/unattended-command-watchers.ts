import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  LOCAL_WATCHER_LIMITS,
  type LocalWatcherEvent,
  type LocalWatcherRuntimeState,
  type LocalWatcherTarget,
  type WatcherCommandOutput,
} from '@canopy/protocol/app-advisor-watchers/local-watchers';
import type { AppAdvisorWatcher } from '@canopy/protocol/app-advisor-watchers/watchers';
import { isReservedProjectId } from '@canopy/protocol/chat-targets';
import { AUTOMATION_HOST_GRACE_MS } from '../automation/scheduler';
import { isPersonalContext } from '../automation/supported-kind';
import {
  isPersistedWatcher,
  parseLegacyWatcherFile,
} from './watcher-store-codec';
import type { WatcherSchedulerHost, WatcherStore } from './watcher-store';

export const COMMAND_CHECK_LEASE_MS = LOCAL_WATCHER_LIMITS.timeoutMs + 30_000;
export const COMMAND_CHECK_HELD_MS = 5 * 60_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;

export interface CommandWatcherCheck {
  readonly watcherId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly command: string;
  readonly cwd: string;
  readonly armedAt: string;
  readonly worktreeCreatedAt?: string;
  readonly interruptedAttempt?: number;
}

export interface CommandWatcherResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly reason?: string;
  readonly output: WatcherCommandOutput;
}

export type CommandWatcherOutcome = CommandWatcherResult | 'not_started' | null;

export interface CommandWatcherHost {
  prepare(
    check: CommandWatcherCheck,
    signal: AbortSignal,
  ): Promise<((stop: AbortSignal) => Promise<CommandWatcherOutcome>) | null>;
  close(): Promise<void>;
}

export interface UnattendedCommandWatchersOptions {
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  readonly graceMs?: number;
  readonly warn?: (message: string) => void;
}

type CommandWatcherRow = AppAdvisorWatcher & {
  readonly target: Extract<LocalWatcherTarget, { kind: 'command_watch' }>;
  readonly runtimeState: LocalWatcherRuntimeState;
};

interface RunningCheck {
  readonly stop: AbortController;
  attempt?: number;
  done: Promise<void>;
}

function commandWatcherRow(row: unknown): CommandWatcherRow | null {
  if (!isPersistedWatcher(row) || Reflect.get(row, 'kind') !== undefined)
    return null;
  const { target, runtimeState } = row;
  if (
    target.kind !== 'command_watch' ||
    runtimeState?.kind !== 'local_watcher' ||
    (row.status !== 'active' && row.status !== 'firing')
  )
    return null;
  return { ...row, target, runtimeState };
}

function runsUnattended(row: CommandWatcherRow): boolean {
  const { destination, executionScope: scope = destination } = row;
  return (
    row.runtimeState.pendingDelivery === undefined &&
    row.runtimeState.cancellationPending === undefined &&
    row.pendingLocalDelivery === undefined &&
    row.botModeOrigins === undefined &&
    destination.delegationId === undefined &&
    scope.projectId === destination.projectId &&
    scope.worktreeId === destination.worktreeId &&
    !isReservedProjectId(scope.projectId) &&
    (row.executionContext === undefined ||
      isPersonalContext(row.executionContext))
  );
}

function commandWatcherRows(raw: string | null | undefined): {
  readonly row: CommandWatcherRow;
  readonly saved: unknown;
}[] {
  if (raw === null || raw === undefined) return [];
  return parseLegacyWatcherFile(raw).watchers.flatMap((saved) => {
    const row = commandWatcherRow(saved);
    return row ? [{ row, saved }] : [];
  });
}

export class UnattendedCommandWatchers {
  private readonly running = new Map<string, RunningCheck>();
  private readonly heldUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly graceMs: number;
  private unsubscribe: (() => void)[] = [];
  private cancelTimer: (() => void) | null = null;
  private alone = new AbortController();
  private ended = new AbortController();
  private quietSince = 0;
  private failures = 0;
  private passing = false;
  private again = false;
  private stopped = true;

  constructor(
    private readonly store: Pick<
      WatcherStore,
      'read' | 'changeRow' | 'onCommit'
    >,
    private readonly app: Pick<
      WatcherSchedulerHost,
      'presence' | 'onPresenceChange'
    >,
    private readonly host: CommandWatcherHost,
    private readonly options: UnattendedCommandWatchersOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.graceMs = options.graceMs ?? AUTOMATION_HOST_GRACE_MS;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.ended = new AbortController();
    this.unsubscribe = [
      this.app.onPresenceChange(() => this.waitForApp()),
      this.store.onCommit((legacy) => {
        if (!legacy) return;
        if (this.running.size > 0) void this.stopWithdrawn();
        this.kick();
      }),
    ];
    this.waitForApp();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe.splice(0).forEach((off) => off());
    this.arm(null);
    this.alone.abort();
    this.ended.abort();
    const checks = [...this.running.values()];
    for (const check of checks) check.stop.abort();
    await Promise.allSettled(checks.map((check) => check.done));
    await this.host.close();
  }

  noteApp(): void {
    if (!this.stopped && this.app.presence() === 'detached') this.waitForApp();
  }

  private waitForApp(): void {
    this.quietSince = this.now();
    this.alone.abort();
    this.alone = new AbortController();
    this.arm(0);
  }

  private quietMs(): number {
    return Math.max(0, this.quietSince + this.graceMs - this.now());
  }

  private timer(run: () => void, ms: number): () => void {
    if (this.options.setTimer) return this.options.setTimer(run, ms);
    const timer = setTimeout(run, ms);
    timer.unref();
    return (): void => clearTimeout(timer);
  }

  private arm(ms: number | null): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (ms === null || this.stopped || this.app.presence() !== 'detached')
      return;
    this.cancelTimer = this.timer(
      () => {
        this.cancelTimer = null;
        void this.pass();
      },
      Math.min(MAX_TIMER_MS, Math.max(ms, this.quietMs())),
    );
  }

  private kick(): void {
    if (this.passing) this.again = true;
    else this.arm(0);
  }

  private backoffMs(failures: number): number {
    return Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(failures, 10));
  }

  private async pass(): Promise<void> {
    if (this.stopped || this.passing) return;
    if (this.app.presence() !== 'detached' || this.quietMs() > 0) {
      this.arm(0);
      return;
    }
    this.passing = true;
    this.again = false;
    const alone = this.alone.signal;
    let nextMs: number | null = null;
    try {
      const nextAt = await this.startDue(alone);
      this.failures = 0;
      if (nextAt !== undefined) nextMs = Math.max(0, nextAt - this.now());
    } catch {
      if (alone.aborted) nextMs = 0;
      else {
        this.options.warn?.('Command watchers could not be read.');
        nextMs = this.backoffMs(this.failures++);
      }
    } finally {
      this.passing = false;
      this.arm(this.again ? 0 : nextMs);
    }
  }

  private async startDue(alone: AbortSignal): Promise<number | undefined> {
    const { legacy } = await this.store.read('legacy', alone);
    alone.throwIfAborted();
    const now = this.now();
    const rows = commandWatcherRows(legacy?.raw)
      .filter(({ row }) => runsUnattended(row))
      .map((entry) => ({
        ...entry,
        dueAt: Math.max(
          Date.parse(entry.row.runtimeState.nextAttemptAt),
          this.heldUntil.get(entry.row.id) ?? 0,
        ),
      }))
      .sort((left, right) => left.dueAt - right.dueAt);
    const ids = new Set(rows.map(({ row }) => row.id));
    for (const id of [...this.heldUntil.keys()])
      if (!ids.has(id)) this.heldUntil.delete(id);
    let nextAt: number | undefined;
    for (const { row, saved, dueAt } of rows) {
      if (this.running.has(row.id)) continue;
      if (dueAt > now) {
        nextAt ??= dueAt;
        continue;
      }
      if (this.running.size >= LOCAL_WATCHER_LIMITS.concurrency) break;
      const check: RunningCheck = {
        stop: new AbortController(),
        done: Promise.resolve(),
      };
      this.running.set(row.id, check);
      check.done = this.check(row, saved, check, alone)
        .catch(() => {
          if (alone.aborted) return;
          this.hold(row.id);
          this.options.warn?.('A command watcher check could not start.');
        })
        .finally(() => {
          this.running.delete(row.id);
          this.kick();
        });
    }
    return nextAt;
  }

  private hold(id: string): void {
    this.heldUntil.set(id, this.now() + COMMAND_CHECK_HELD_MS);
  }

  private async check(
    row: CommandWatcherRow,
    saved: unknown,
    check: RunningCheck,
    alone: AbortSignal,
  ): Promise<void> {
    const { target, runtimeState: state } = row;
    const { projectId, worktreeId } = row.destination;
    const outOfAttempts = state.attempts >= target.maxAttempts;
    const run =
      outOfAttempts && state.running !== true
        ? null
        : await this.host.prepare(
            {
              watcherId: row.id,
              projectId,
              worktreeId,
              command: target.command,
              cwd: target.cwd,
              armedAt: row.createdAt,
              ...(row.executionScope && {
                worktreeCreatedAt: row.executionScope.createdAt,
              }),
              ...(state.running === true && {
                interruptedAttempt: state.attempts,
              }),
            },
            alone,
          );
    if (run === null) {
      this.hold(row.id);
      return;
    }
    const attempt = state.attempts + (outOfAttempts ? 0 : 1);
    const leaseUntil = new Date(
      this.now() + COMMAND_CHECK_LEASE_MS,
    ).toISOString();
    const reserved = await this.store.changeRow(
      row.id,
      (current) => {
        if (!isDeepStrictEqual(current, saved)) return null;
        return outOfAttempts
          ? this.withFinding(current, state, {
              outcome: 'failure',
              reason: 'interrupted',
              attempts: attempt,
            })
          : this.withState(current, {
              ...state,
              attempts: attempt,
              running: true,
              nextAttemptAt: leaseUntil,
            });
      },
      alone,
    );
    if (!reserved || outOfAttempts) return;
    check.attempt = attempt;
    const result = await run(check.stop.signal);
    if (result === null) return;
    if (result === 'not_started' && !check.stop.signal.aborted)
      this.hold(row.id);
    await this.save(row, attempt, leaseUntil, result);
  }

  private async save(
    row: CommandWatcherRow,
    attempt: number,
    leaseUntil: string,
    result: CommandWatcherResult | 'not_started',
  ): Promise<void> {
    const { intervalSeconds, maxAttempts } = row.target;
    const nextAttemptAt = new Date(
      this.now() + intervalSeconds * 1_000,
    ).toISOString();
    const change = (
      current: Record<string, unknown>,
    ): Record<string, unknown> | null => {
      const state = commandWatcherRow(current)?.runtimeState;
      if (
        state?.running !== true ||
        state.attempts !== attempt ||
        state.nextAttemptAt !== leaseUntil ||
        state.pendingDelivery !== undefined
      )
        return null;
      if (result === 'not_started')
        return this.withState(current, {
          ...row.runtimeState,
          ...(state.cancellationPending && {
            cancellationPending: state.cancellationPending,
          }),
        });
      const notYet =
        result.reason === undefined &&
        result.exitCode === 1 &&
        attempt < maxAttempts;
      if (notYet)
        return this.withState(current, {
          ...state,
          running: false,
          nextAttemptAt,
        });
      const succeeded = result.reason === undefined && result.exitCode === 0;
      return this.withFinding(current, state, {
        outcome: succeeded ? 'success' : 'failure',
        reason:
          result.reason ??
          (succeeded
            ? 'exit_zero'
            : result.exitCode === 1
              ? 'max_attempts'
              : 'exit_status'),
        attempts: attempt,
        exitCode: result.exitCode,
        signal: result.signal,
        output: result.output,
      });
    };
    for (let failures = 0; ; failures += 1) {
      try {
        await this.store.changeRow(
          row.id,
          change,
          new AbortController().signal,
        );
        return;
      } catch {
        this.options.warn?.('A command watcher result could not be saved.');
        if (this.stopped) return;
        await this.pause(this.backoffMs(failures));
      }
    }
  }

  private pause(ms: number): Promise<void> {
    const { signal } = this.ended;
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        cancel();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const cancel = this.timer(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  private withState(
    row: Record<string, unknown>,
    state: LocalWatcherRuntimeState,
  ): Record<string, unknown> {
    return {
      ...row,
      updatedAt: new Date(this.now()).toISOString(),
      runtimeState: state,
    };
  }

  private withFinding(
    row: Record<string, unknown>,
    state: LocalWatcherRuntimeState,
    finding: Omit<LocalWatcherEvent, 'type' | 'completedAt'>,
  ): Record<string, unknown> {
    const at = new Date(this.now()).toISOString();
    return {
      ...this.withState(row, {
        ...state,
        running: false,
        nextAttemptAt: at,
        pendingDelivery: {
          eventId: randomUUID(),
          attempts: 0,
          event: {
            type: 'local_watcher_resolved',
            completedAt: at,
            ...finding,
          },
        },
      }),
      status: 'firing',
    };
  }

  private async stopWithdrawn(): Promise<void> {
    try {
      const { legacy } = await this.store.read('legacy', this.ended.signal);
      const rows = new Map(
        commandWatcherRows(legacy?.raw).map(({ row }) => [row.id, row]),
      );
      for (const [id, check] of this.running) {
        if (check.attempt === undefined) continue;
        const state = rows.get(id)?.runtimeState;
        if (
          state === undefined ||
          state.cancellationPending !== undefined ||
          state.attempts !== check.attempt
        )
          check.stop.abort();
      }
    } catch {}
  }
}
