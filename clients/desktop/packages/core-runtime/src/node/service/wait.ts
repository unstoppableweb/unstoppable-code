import type { ServiceState } from './backend';
import type { ServiceLiveWork } from './change-record';
import { classifyServing, isSameServing, type ServiceServing } from './serving';

export type ServiceDaemonProbe =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'published';
      readonly pid: number;
      readonly buildVersion: string;
      readonly descriptorLifetime: 'service' | undefined;
      readonly reachable: boolean;
      readonly lifetime?: string;
      readonly owner?: string;
      readonly daemonEpoch?: string;
      readonly running?: ServiceLiveWork;
    };

export interface ServiceDaemonHolder {
  readonly pid: number;
  readonly buildVersion: string;
  readonly runsInBackground?: true;
}

export type ServiceWaitOutcome =
  | {
      readonly kind: 'ready';
      readonly pid: number;
      readonly buildVersion: string;
      readonly owner: string | undefined;
      readonly daemonEpoch: string | undefined;
      readonly waitedFor: readonly ServiceDaemonHolder[];
    }
  | { readonly kind: 'held'; readonly holder: ServiceDaemonHolder }
  | { readonly kind: 'not_replaced'; readonly pid: number }
  | { readonly kind: 'refused'; readonly exitCode: number }
  | { readonly kind: 'exec_failed'; readonly state: ServiceState }
  | { readonly kind: 'failed'; readonly state: ServiceState }
  | {
      readonly kind: 'timeout';
      readonly state: ServiceState | null;
      readonly unanswered: boolean;
      readonly notStarted: boolean;
    };

export interface ServiceWaiting {
  readonly kind: 'waiting';
  readonly pid: number;
  readonly holder: ServiceDaemonHolder;
}

export interface ServiceWaitBudget {
  readonly timeoutMs: number;
}

export interface ServiceWaitOptions {
  readonly readState: (budget: ServiceWaitBudget) => Promise<ServiceState>;
  readonly probe: (budget: ServiceWaitBudget) => Promise<ServiceDaemonProbe>;
  readonly onWaiting?: (holder: ServiceDaemonHolder) => void;
  readonly onStopping?: () => void;
  readonly after?: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly isProbeDeadline: (error: unknown) => boolean;
  readonly timeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly intervalMs?: number;
}

export const SERVICE_WAITING_CONFIRM_MS = 3_000;

export interface ServiceInstallWaitOptions extends ServiceWaitOptions {
  readonly waitingConfirmMs: number;
}

export function isServiceStartImpossible(outcome: ServiceWaitOutcome): boolean {
  if (outcome.kind === 'exec_failed') return true;
  if (outcome.kind !== 'failed') return false;
  const problem = outcome.state.startProblem?.kind;
  return problem === 'cannot_run' || problem === 'setup';
}

export const SERVICE_STOP_TIMEOUT_MS = 100_000;

function serviceStartFailure(
  state: ServiceState,
): Extract<
  ServiceWaitOutcome,
  { kind: 'exec_failed' | 'refused' | 'failed' }
> | null {
  switch (state.startProblem?.kind) {
    case 'cannot_run':
      return { kind: 'exec_failed', state };
    case 'setup':
      return { kind: 'failed', state };
    case 'refused':
      return { kind: 'refused', exitCode: state.startProblem.exitCode };
    case undefined:
      return state.phase === 'failed' ? { kind: 'failed', state } : null;
  }
}

export function waitForServiceDaemon(
  options: ServiceInstallWaitOptions,
): Promise<ServiceWaitOutcome | ServiceWaiting>;
export function waitForServiceDaemon(
  options: ServiceWaitOptions,
): Promise<ServiceWaitOutcome>;
export async function waitForServiceDaemon(
  options: ServiceWaitOptions & Partial<ServiceInstallWaitOptions>,
): Promise<ServiceWaitOutcome | ServiceWaiting> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const { after } = options;
  let started = after === undefined;
  let ends =
    options.now() +
    (started ? timeoutMs : (options.stopTimeoutMs ?? SERVICE_STOP_TIMEOUT_MS));
  let stoppingSeen = false;
  const waitedFor: ServiceDaemonHolder[] = [];
  let alive: { readonly state: ServiceState; readonly since: number } | null =
    null;
  let last: Extract<
    ServiceWaitOutcome,
    { kind: 'held' | 'not_replaced' | 'failed' | 'timeout' }
  > = {
    kind: 'timeout',
    state: null,
    unanswered: false,
    notStarted: !started,
  };
  let answered: {
    readonly state: ServiceState;
    readonly daemon: ServiceDaemonProbe;
  } | null = null;
  const budget = (): ServiceWaitBudget => ({
    timeoutMs: Math.max(1, Math.ceil(ends - options.now())),
  });
  for (;;) {
    const state = await options.readState(budget()).catch(() => null);
    if (
      state === null ||
      state.phase !== 'active' ||
      state.pid <= 0 ||
      (alive !== null && !isSameServing(alive.state, state))
    )
      alive = null;
    if (state !== null && after !== undefined && !started) {
      if (state.start === after) {
        last =
          state.pid > 0
            ? { kind: 'not_replaced', pid: state.pid }
            : state.phase === 'failed'
              ? { kind: 'failed', state }
              : { kind: 'timeout', state, unanswered: false, notStarted: true };
        if (!stoppingSeen) options.onStopping?.();
        stoppingSeen = true;
      } else {
        started = true;
        ends = options.now() + timeoutMs;
      }
    }
    if (state !== null && started) {
      const failure = serviceStartFailure(state);
      if (failure !== null) return failure;
      const sampled: ServiceServing = await options.probe(budget()).then(
        (daemon) => {
          answered = { state, daemon };
          return classifyServing(state, daemon);
        },
        (error: unknown): ServiceServing => {
          const isDeadline = options.isProbeDeadline(error);
          const isCutOff = isDeadline && budget().timeoutMs <= 1;
          if (!isCutOff) answered = null;
          else if (answered !== null && isSameServing(state, answered.state))
            return classifyServing(state, answered.daemon);
          return {
            kind: 'unknown',
            state,
            reason: isDeadline && state.pid > 0 ? 'unreachable' : 'unread',
          };
        },
      );
      const reported = waitedFor[waitedFor.length - 1]?.pid;
      const closing =
        sampled.kind === 'serving' ||
        (sampled.kind === 'held' && sampled.holder.pid !== reported)
          ? await options.readState(budget()).catch(() => null)
          : state;
      const serving: ServiceServing =
        closing === null || !isSameServing(state, closing)
          ? { kind: 'unknown', state: closing, reason: 'changed' }
          : sampled.kind === 'serving' && closing.phase !== 'active'
            ? { kind: 'unknown', state: closing, reason: 'not_active' }
            : sampled;
      if (serving.kind === 'serving' && options.now() <= ends)
        return {
          kind: 'ready',
          pid: serving.pid,
          buildVersion: serving.buildVersion,
          owner: serving.owner,
          daemonEpoch: serving.daemonEpoch,
          waitedFor,
        };
      if (serving.kind === 'held') {
        const { holder } = serving;
        if (reported !== holder.pid) {
          waitedFor.push(holder);
          options.onWaiting?.(holder);
        }
        last = { kind: 'held', holder };
        if (state.phase === 'active' && state.pid > 0) {
          const now = options.now();
          alive ??= { state, since: now };
          if (
            options.waitingConfirmMs !== undefined &&
            now - alive.since >= options.waitingConfirmMs
          )
            return { kind: 'waiting', pid: state.pid, holder };
        }
      } else
        last = {
          kind: 'timeout',
          state: serving.state ?? state,
          unanswered:
            serving.kind === 'serving' ||
            (serving.kind === 'unknown' &&
              (serving.reason === 'unreachable' ||
                serving.reason === 'not_service')),
          notStarted: false,
        };
    }
    const remaining = ends - options.now();
    if (remaining <= 0) return last;
    await options.sleep(Math.min(intervalMs, remaining));
    if (options.now() >= ends) return last;
  }
}
