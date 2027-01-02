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
import { copilotVaultOwnedElsewhereError } from './daemon-copilot-vault-route';
import { copilotSetupInProgressError } from './service-errors';

export const DAEMON_COPILOT_CONNECTION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const ADMIT = 'worker.agent.copilotConnection.admit' as const;
const SETTLE = 'worker.agent.copilotConnection.settle' as const;
const CANCEL = 'worker.agent.copilotConnection.cancel' as const;
const OPERATIONS = [ADMIT, SETTLE, CANCEL] as const;
const CALL_TIMEOUT_MS = 10_000;
const DAEMON_UNAVAILABLE_CODE =
  'worker.agent.copilotConnection.daemonUnavailable';
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 5_000;
const SETTLE_WAIT_MS = 2_000;

type Action = WorkerAgentCopilotConnectionAction;
type Outcome = 'succeeded' | 'failed' | 'cancelled';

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

export function payloadOf(
  error: unknown,
): { kind?: string; code?: string } | null {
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

interface Admitted {
  readonly action: Action;
  readonly owner: string;
  readonly controller: AbortController;
  readonly deadline: AbortSignal;
  started: boolean;
  done?: Promise<unknown>;
}

export type CopilotSetupHoldEnd = 'service_replaced' | 'service_kept';

export interface CopilotSetupHold {
  release(end: CopilotSetupHoldEnd): Promise<void>;
}

export interface CopilotConnectionDaemonRoute {
  run<T>(
    owner: string,
    action: Action,
    work: (signal: AbortSignal) => Promise<T>,
    options?: { readonly stop?: AbortSignal },
  ): Promise<T>;
  cancel(owner: string): Promise<void>;
  abortAll(): Promise<void>;
  probe(): Promise<void>;
  setupRunning(): boolean;
  holdSetups(): CopilotSetupHold | null;
  runAdmitted<T>(
    ticket: string,
    action: Action,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>;
}

export function createCopilotConnectionDaemonRoute(options: {
  readonly sessions: CopilotConnectionRouteSessions;
  readonly daemonHeldElsewhere: () => Promise<boolean>;
}): CopilotConnectionDaemonRoute {
  const { sessions } = options;
  const admitted = new Map<string, Admitted>();
  let closed = false;
  let compensating = new Set<string>();
  let epoch = 0;
  let setups = 0;
  let held = false;

  const typed = async (error: unknown): Promise<unknown> => {
    const payload = payloadOf(error);
    if (payload?.code === WORKER_AGENT_COPILOT_CONNECTION_CODES.busy)
      return copilotSetupInProgressError('Copilot setup is already running.');
    if (await options.daemonHeldElsewhere())
      return copilotVaultOwnedElsewhereError();
    return payload ? error : createCopilotConnectionUnavailableError(error);
  };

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

  const persist = async (
    send: () => Promise<unknown>,
    until: number,
    current: () => boolean = () => true,
  ): Promise<boolean> => {
    let delay = RETRY_FIRST_MS;
    for (;;) {
      try {
        await send();
        return true;
      } catch {}
      if (closed || Date.now() + delay >= until) return false;
      await pause(delay);
      if (!current()) return false;
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  };

  const sendCancel = (
    owner: string,
    current: () => boolean = () => true,
  ): Promise<void> =>
    sessions.run(CANCEL, async (client, callOptions) => {
      if (current()) await client.instruction(CANCEL, { owner }, callOptions);
    });

  const compensate = (owner: string, since = epoch): void => {
    const retries = compensating;
    if (since !== epoch || retries.has(owner)) return;
    retries.add(owner);
    const current = (): boolean => since === epoch;
    void persist(
      () => sendCancel(owner, current),
      Date.now() + WORKER_AGENT_COPILOT_CONNECTION_SETUP_MS,
      current,
    ).finally(() => retries.delete(owner));
  };

  const dropCompensations = (): string[] => {
    const owners = [...compensating];
    compensating = new Set();
    epoch += 1;
    return owners;
  };

  const admit = async (
    owner: string,
    action: Action,
  ): Promise<WorkerAgentCopilotConnectionAdmitResult> => {
    const since = epoch;
    let reply: unknown;
    try {
      reply = await sessions.run(ADMIT, (client, callOptions) =>
        client.instruction(ADMIT, { owner, action }, callOptions),
      );
    } catch (error) {
      if (admissionUnknown(error)) compensate(owner, since);
      throw await typed(error);
    }
    const parsed =
      WorkerAgentCopilotConnectionAdmitResultSchema.safeParse(reply);
    if (!parsed.success) {
      compensate(owner, since);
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

  const settle = async (
    ticket: string,
    outcome: Outcome,
    until: number,
  ): Promise<void> => {
    const settled = persist(
      () =>
        sessions.run(SETTLE, (client, callOptions) =>
          client.instruction(SETTLE, { ticket, outcome }, callOptions),
        ),
      until,
    );
    await Promise.race([settled, pause(SETTLE_WAIT_MS)]);
  };

  const assertNoRunningSetup = (except?: string): void => {
    for (const [ticket, attempt] of admitted)
      if (
        ticket !== except &&
        attempt.started &&
        isWorkerAgentCopilotConnectionMutation(attempt.action)
      )
        throw copilotSetupInProgressError('Copilot setup is already running.');
  };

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

  const runAction: CopilotConnectionDaemonRoute['run'] = async (
    owner,
    action,
    work,
    runOptions,
  ) => {
    if (action !== 'status') assertNoRunningSetup();
    const admission = await admit(owner, action);
    const { ticket, deadlineAtMs } = admission;
    const attempt = admitted.get(ticket);
    const abort = (): void => attempt?.controller.abort();
    runOptions?.stop?.addEventListener('abort', abort, { once: true });
    let outcome: Outcome = 'failed';
    try {
      runOptions?.stop?.throwIfAborted();
      await stop(admission.supersedes);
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
  };

  return {
    async run(owner, action, work, runOptions) {
      runOptions?.stop?.throwIfAborted();
      if (!isWorkerAgentCopilotConnectionMutation(action))
        return runAction(owner, action, work, runOptions);
      if (held) throw createCopilotConnectionUnavailableError();
      setups += 1;
      try {
        return await runAction(owner, action, work, runOptions);
      } finally {
        setups -= 1;
      }
    },
    async probe() {
      try {
        await sessions.run(ADMIT, () => Promise.resolve());
      } catch (error) {
        throw await typed(error);
      }
    },
    setupRunning: () => setups > 0,
    holdSetups() {
      if (held || setups > 0) return null;
      held = true;
      const dropped = dropCompensations();
      return {
        async release(end) {
          const owners = new Set([...dropped, ...dropCompensations()]);
          try {
            if (end === 'service_kept' && !closed)
              await Promise.all(
                Array.from(owners, (owner) =>
                  sendCancel(owner).catch(() => compensate(owner)),
                ),
              );
          } finally {
            held = false;
          }
        },
      };
    },
    async cancel(owner) {
      let listed: readonly string[] = [];
      try {
        const reply = WorkerAgentCopilotConnectionCancelResultSchema.parse(
          await sessions.run(CANCEL, (client, callOptions) =>
            client.instruction(CANCEL, { owner }, callOptions),
          ),
        );
        listed = reply.cancelled;
      } catch {}
      await stop([...new Set([...listed, ...ownedBy(owner)])]);
    },
    async abortAll() {
      closed = true;
      await stop(Array.from(admitted.keys()));
    },
    runAdmitted,
  };
}

export function selectDaemonCopilotConnection(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform !== null && DAEMON_COPILOT_CONNECTION_PLATFORMS[platform] === true
  );
}
