import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_COPILOT_CONNECTION_CODES,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS,
  isWorkerAgentCopilotConnectionMutation,
  WorkerAgentCopilotConnectionAdmitResultSchema,
  WorkerAgentCopilotConnectionCancelResultSchema,
  type WorkerAgentCopilotConnectionAction,
  type WorkerAgentCopilotConnectionAdmitResult,
} from '@canopy/protocol/canopy-core';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { copilotSetupInProgressError } from './service-errors';

/*
 * The seven `copilot-connection:*` channels on core-daemon (CAN-9909, boss
 * ruling Option A, Dec 21), darwin, linux and win32.
 *
 * The daemon admits every attempt (`worker.agent.copilotConnection.admit`):
 * one setup at a time, a setup supersedes the reads it overtakes, a window's
 * cancel retires that window's attempts, and each attempt has a deadline.
 * Electron main stays the only credential holder: the GitHub App grant, the
 * device flow and the managed runtime are reached only through
 * `copilot/connection.ts`, and only by `runAdmitted`, for a ticket the
 * daemon issued for that action and that has not run. The ticket seam is
 * `worker.agent.providerUsage.refresh`'s (#15224). Only an opaque window
 * key, the action, a ticket and an outcome cross; an outage refuses typed,
 * and nothing is admitted in process.
 */

export const DAEMON_COPILOT_CONNECTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const ADMIT = 'worker.agent.copilotConnection.admit' as const;
const SETTLE = 'worker.agent.copilotConnection.settle' as const;
const CANCEL = 'worker.agent.copilotConnection.cancel' as const;
const OPERATIONS = [ADMIT, SETTLE, CANCEL] as const;
/** Bounds each call, its session setup and owner handover included. */
const CALL_TIMEOUT_MS = 10_000;
const DAEMON_UNAVAILABLE_CODE =
  'worker.agent.copilotConnection.daemonUnavailable';
/** A settle or compensating cancel the daemon missed is sent again. */
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 5_000;
/** How long an attempt's result waits for its first settle to land. */
const SETTLE_WAIT_MS = 2_000;

type Action = WorkerAgentCopilotConnectionAction;
type Outcome = 'succeeded' | 'failed' | 'cancelled';

/** The retryable outage refusal every unreachable-daemon path answers. */
export function createCopilotConnectionUnavailableError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: DAEMON_UNAVAILABLE_CODE,
      message:
        "Copilot setup isn't available while the background service is unreachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

/** A credential step asked for without a live daemon ticket for it. */
export class CopilotAttemptNotAdmittedError extends Error {
  constructor() {
    super('This Copilot step was not admitted by the background service.');
    this.name = 'CopilotAttemptNotAdmittedError';
  }
}

export type CopilotConnectionRouteSessions = Pick<
  ElectronDaemonRouteSessions<ElectronDaemonClient>,
  'run'
>;

/** The route's sessions on main's shared lane, with owner handover. */
export function createCopilotConnectionRouteSessions(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): CopilotConnectionRouteSessions {
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: CALL_TIMEOUT_MS,
    ...host,
    operations: OPERATIONS,
    clientInstanceId: 'electron-main:copilot-connection',
    grants: [WORKER_AGENT_COPILOT_CONNECTION_GRANT],
    unavailable: createCopilotConnectionUnavailableError,
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message: "The background service doesn't serve Copilot setup.",
        retry: { kind: 'never' },
      }),
  });
}

/**
 * A daemon refusal's payload. Read by shape as well as by class: a client
 * error from another copy of `@canopy/core-client` (a second bundle or an
 * isolated module registry) is still the daemon's answer, not an outage.
 */
function payloadOf(error: unknown): { kind?: string; code?: string } | null {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  )
    return error.payload;
  if (!(error instanceof Error)) return null;
  const payload: unknown = Reflect.get(error, 'payload');
  if (typeof payload !== 'object' || payload === null) return null;
  const kind: unknown = Reflect.get(payload, 'kind');
  const code: unknown = Reflect.get(payload, 'code');
  if (typeof kind !== 'string') return null;
  return { kind, ...(typeof code === 'string' ? { code } : {}) };
}

/**
 * Whether a failed admission may still have been admitted: the call timed
 * out, the connection dropped or the reply was lost, rather than the daemon
 * refusing it.
 */
function admissionUnknown(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload === null ||
    payload.kind === 'unavailable' ||
    payload.kind === 'deadline_exceeded' ||
    payload.kind === 'cancelled'
  );
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** The daemon's busy refusal keeps the copy the setup surface shows. */
function typed(error: unknown): unknown {
  const payload = payloadOf(error);
  if (payload?.code === WORKER_AGENT_COPILOT_CONNECTION_CODES.busy)
    return copilotSetupInProgressError('Copilot setup is already running.');
  if (payload) return error;
  return createCopilotConnectionUnavailableError(error);
}

interface Admitted {
  readonly action: Action;
  readonly owner: string;
  readonly controller: AbortController;
  readonly deadline: AbortSignal;
  started: boolean;
  done?: Promise<unknown>;
}

export interface CopilotConnectionDaemonRoute {
  /**
   * Asks the daemon to admit `action` for the window `owner`, stops the
   * attempts it supersedes, then runs `work` under the issued ticket and
   * settles it. `work` gets the attempt's signal: the window going away,
   * the daemon retiring it or its deadline aborts it.
   */
  run<T>(
    owner: string,
    action: Action,
    work: (signal: AbortSignal) => Promise<T>,
    options?: { readonly stop?: AbortSignal },
  ): Promise<T>;
  /** The window's cancel: the daemon retires its attempts, and main stops them. */
  cancel(owner: string): Promise<void>;
  /** Stops every attempt main runs; for quit. */
  abortAll(): Promise<void>;
  /**
   * Runs `work` only for a ticket the daemon issued for `action` in an
   * admission reply, once. Anything else refuses before `work` runs.
   */
  runAdmitted<T>(
    ticket: string,
    action: Action,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

export function createCopilotConnectionDaemonRoute(options: {
  readonly sessions: CopilotConnectionRouteSessions;
}): CopilotConnectionDaemonRoute {
  const { sessions } = options;
  /** Only admission replies the daemon sent add a ticket here. */
  const admitted = new Map<string, Admitted>();
  /** Set at quit: nothing is sent again after that. */
  let closed = false;
  /** One compensating cancel per window at a time. */
  const compensating = new Set<string>();

  const call = async <R>(pending: () => Promise<R>): Promise<R> => {
    try {
      return await pending();
    } catch (error) {
      throw typed(error);
    }
  };

  // Aborts each attempt and waits for those already running. One that has
  // not started yet refuses when it reaches `runAdmitted`.
  const stop = async (tickets: readonly string[]): Promise<void> => {
    const pending: Promise<unknown>[] = [];
    for (const ticket of tickets) {
      const attempt = admitted.get(ticket);
      if (!attempt) continue;
      attempt.controller.abort();
      if (attempt.done) pending.push(attempt.done);
    }
    await Promise.allSettled(pending);
  };

  /**
   * Sends `send` until the daemon answers it or `until` (epoch ms) passes,
   * backing off between tries. Resolves whether it was answered; never
   * throws.
   */
  const persist = async (
    send: () => Promise<unknown>,
    until: number,
  ): Promise<boolean> => {
    let delay = RETRY_FIRST_MS;
    for (;;) {
      try {
        await send();
        return true;
      } catch {
        // Sent again below, while the attempt can still hold the daemon.
      }
      if (closed || Date.now() + delay >= until) return false;
      await pause(delay);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  };

  /**
   * An admission whose reply never came may still hold a ticket on the
   * daemon, and a setup ticket would hold the setup slot for its whole
   * window. Main cancels the window's attempts on the daemon instead; a
   * cancelled setup frees the slot within the daemon's short stopping bound.
   */
  const compensate = (owner: string): void => {
    if (compensating.has(owner)) return;
    compensating.add(owner);
    void persist(
      () =>
        call(() =>
          sessions.run(CANCEL, (client, callOptions) =>
            client.instruction(CANCEL, { owner }, callOptions),
          ),
        ),
      Date.now() + WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS,
    ).finally(() => compensating.delete(owner));
  };

  const admit = async (
    owner: string,
    action: Action,
  ): Promise<WorkerAgentCopilotConnectionAdmitResult> => {
    let reply: unknown;
    try {
      reply = await sessions.run(ADMIT, (client, callOptions) =>
        client.instruction(ADMIT, { owner, action }, callOptions),
      );
    } catch (error) {
      // Judged on the daemon's own answer, before it is typed for the UI.
      if (admissionUnknown(error)) compensate(owner);
      throw typed(error);
    }
    const parsed =
      WorkerAgentCopilotConnectionAdmitResultSchema.safeParse(reply);
    if (!parsed.success) {
      compensate(owner);
      throw createCopilotConnectionUnavailableError();
    }
    const { ticket, deadlineAtMs } = parsed.data;
    admitted.set(ticket, {
      action,
      owner,
      controller: new AbortController(),
      deadline: AbortSignal.timeout(Math.max(deadlineAtMs - Date.now(), 0)),
      started: false,
    });
    return parsed.data;
  };

  /**
   * Settles the ticket, sending it again until the daemon answers or the
   * ticket's deadline passes, so a lost settle never holds the setup slot
   * for the whole setup window. The attempt's result waits only briefly for
   * the first answer.
   */
  const settle = async (
    ticket: string,
    outcome: Outcome,
    until: number,
  ): Promise<void> => {
    const settled = persist(
      () =>
        call(() =>
          sessions.run(SETTLE, (client, callOptions) =>
            client.instruction(SETTLE, { ticket, outcome }, callOptions),
          ),
        ),
      until,
    );
    await Promise.race([settled, pause(SETTLE_WAIT_MS)]);
  };

  /**
   * Main's own one-setup guard. A started setup refuses every other attempt
   * but status, whatever the daemon answered: a restarted or newly adopted
   * daemon no longer knows the setup main is still running.
   */
  const assertNoRunningSetup = (except?: string): void => {
    for (const [ticket, attempt] of admitted)
      if (
        ticket !== except &&
        attempt.started &&
        isWorkerAgentCopilotConnectionMutation(attempt.action)
      )
        throw copilotSetupInProgressError('Copilot setup is already running.');
  };

  /** The window's own attempts main is holding, status reads aside. */
  const ownedBy = (owner: string): string[] =>
    Array.from(admitted)
      .filter(
        ([, attempt]) => attempt.owner === owner && attempt.action !== 'status',
      )
      .map(([ticket]) => ticket);

  const runAdmitted = async <T>(
    ticket: string,
    action: Action,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const attempt = admitted.get(ticket);
    if (!attempt || attempt.action !== action || attempt.started)
      throw new CopilotAttemptNotAdmittedError();
    attempt.started = true;
    const signal = AbortSignal.any([
      attempt.controller.signal,
      attempt.deadline,
    ]);
    const done = (async (): Promise<T> => {
      signal.throwIfAborted();
      return work(signal);
    })();
    attempt.done = done.catch(() => undefined);
    try {
      return await done;
    } finally {
      admitted.delete(ticket);
    }
  };

  return {
    async run(owner, action, work, runOptions) {
      runOptions?.stop?.throwIfAborted();
      if (action !== 'status') assertNoRunningSetup();
      const admission = await admit(owner, action);
      const { ticket, deadlineAtMs } = admission;
      const attempt = admitted.get(ticket);
      const abort = (): void => attempt?.controller.abort();
      runOptions?.stop?.addEventListener('abort', abort, { once: true });
      let outcome: Outcome = 'failed';
      try {
        // The window may have gone while its admission was in flight, before
        // the listener above was attached.
        runOptions?.stop?.throwIfAborted();
        // A setup waits until the attempts it overtook have stopped.
        await stop(admission.supersedes);
        // Another setup may have started while this one waited for its
        // admission.
        if (action !== 'status') assertNoRunningSetup(ticket);
        const result = await runAdmitted(ticket, action, work);
        outcome = 'succeeded';
        return result;
      } catch (error) {
        if (
          attempt?.controller.signal.aborted === true ||
          runOptions?.stop?.aborted === true
        )
          outcome = 'cancelled';
        throw error;
      } finally {
        runOptions?.stop?.removeEventListener('abort', abort);
        admitted.delete(ticket);
        await settle(ticket, outcome, deadlineAtMs);
      }
    },
    async cancel(owner) {
      let listed: readonly string[] = [];
      try {
        const reply = WorkerAgentCopilotConnectionCancelResultSchema.parse(
          await call(() =>
            sessions.run(CANCEL, (client, callOptions) =>
              client.instruction(CANCEL, { owner }, callOptions),
            ),
          ),
        );
        listed = reply.cancelled;
      } catch {
        // Stopping is always safe: an unreachable daemon still lets the
        // window stop its own attempts below.
      }
      // The daemon's list and the window's own attempts: a restarted or
      // newly adopted daemon answers `cancelled: []` for attempts main is
      // still running.
      await stop([...new Set([...listed, ...ownedBy(owner)])]);
    },
    async abortAll() {
      closed = true;
      await stop(Array.from(admitted.keys()));
    },
    runAdmitted,
  };
}

/** Whether this platform runs Copilot setup through the daemon. */
export function selectDaemonCopilotConnection(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform !== null && DAEMON_COPILOT_CONNECTION_PLATFORMS[platform] === true
  );
}
