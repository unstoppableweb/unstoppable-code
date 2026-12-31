import {
  turnRunNotFoundError,
  type CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import type {
  MainHostedSteeredInput,
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type {
  ChatInputAttempt,
  ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type { MainHostedOutcome } from './chat-turn-main-hosted';

export type MainHostedRaise = (
  request: Extract<
    WorkerAgentHostActionRequest,
    { kind: `chatTurn.mainHosted.${string}` }
  >,
  signal: AbortSignal,
) => Promise<WorkerAgentHostResult>;

type SteeringTarget = NonNullable<ChatInputAttempt['target']>;

export interface MainHostedControls {
  target(): SteeringTarget | undefined;
  describe(attemptId: string, input: MainHostedSteeredInput): void;
  canSteer(): boolean;
  refresh(fresh?: boolean): Promise<ChatSteeringCapabilities>;
  bindQueue(
    release: (outcome: MainHostedOutcome, creditRefused?: boolean) => void,
  ): void;
  queueBound(): boolean;
  stop(): Promise<boolean>;
  detach(): void;
  failedEnd(): void;
  ended(outcome: MainHostedOutcome, creditRefused?: boolean): void;
}

export function attachMainHostedControls(
  turns: Pick<CoreChatTurnRuns, 'attach'>,
  turnRunId: string,
  raise: MainHostedRaise,
  leaseActive: () => boolean,
): MainHostedControls | undefined {
  const active = new AbortController();
  let pending: Promise<boolean> | undefined;
  let target: SteeringTarget | undefined;
  const described = new Map<string, MainHostedSteeredInput>();
  const canSteer = (): boolean =>
    !active.signal.aborted && !pending && leaseActive();
  const attachment = turns.attach(turnRunId, async (params) => {
    if (params.handoff || params.turnRunId !== turnRunId)
      throw new Error('Unavailable turn handoff.');
    const input = described.get(params.attemptId);
    described.delete(params.attemptId);
    if (!canSteer()) throw turnRunNotFoundError();
    const answer = await raise(
      {
        kind: 'chatTurn.mainHosted.steer',
        turnRunId,
        params,
        ...(input && { input }),
      },
      AbortSignal.any([active.signal, AbortSignal.timeout(15000)]),
    );
    if (
      answer.status !== 'chatTurn.mainHosted.steer' ||
      answer.turnRunId !== turnRunId ||
      answer.result.attemptId !== params.attemptId
    )
      throw new Error('Unconfirmed steer.');
    return answer.result;
  });
  if (!attachment) return undefined;
  let releaseQueue: Parameters<MainHostedControls['bindQueue']>[0] | undefined;
  let sequence = 0;
  let settle: ((cancelled: boolean) => void) | undefined;
  const requestStop = async (): Promise<boolean> => {
    const timeout = AbortSignal.timeout(15000);
    const cancel = new AbortController();
    const signal = AbortSignal.any([timeout, cancel.signal]);
    const end = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const refused = new Promise<false>((resolve) => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
    });
    try {
      const ack = raise(
        { kind: 'chatTurn.mainHosted.stop', turnRunId },
        signal,
      ).then(
        (answer) =>
          answer.status === 'chatTurn.mainHosted.stop' &&
          answer.turnRunId === turnRunId &&
          answer.stopped,
      );
      const both = Promise.all(
        [ack, end].map(async (leg) => {
          if (!(await leg)) cancel.abort();
        }),
      ).then(() => !signal.aborted);
      return await Promise.race([both, refused]);
    } catch {
      return false;
    } finally {
      cancel.abort();
      settle = undefined;
    }
  };
  let reading: Promise<ChatSteeringCapabilities> | undefined;
  const read = async (): Promise<ChatSteeringCapabilities> => {
    const current = ++sequence;
    const response = await raise(
      { kind: 'chatTurn.mainHosted.capabilities', turnRunId },
      AbortSignal.any([active.signal, AbortSignal.timeout(5000)]),
    );
    if (
      response.status !== 'chatTurn.mainHosted.capabilities' ||
      response.turnRunId !== turnRunId ||
      !response.capabilities ||
      current !== sequence ||
      !canSteer()
    )
      throw new Error('No current steering capabilities.');
    await attachment.sink({
      kind: 'steering',
      turnRunId,
      sequence: current,
      ...response.capabilities,
    });
    target = response.target;
    return response.capabilities;
  };
  return {
    canSteer,
    target: () => target,
    describe(attemptId, input) {
      described.set(attemptId, input);
    },
    bindQueue(release) {
      releaseQueue ??= release;
    },
    queueBound: () => releaseQueue !== undefined,
    refresh(fresh = false) {
      if (fresh && reading) {
        const again = (): Promise<ChatSteeringCapabilities> => this.refresh();
        return reading.then(again, again);
      }
      if (!canSteer())
        return Promise.reject(new Error('Unavailable turn handoff.'));
      reading ??= read().finally(() => {
        reading = undefined;
      });
      return reading;
    },
    stop() {
      if (pending) return pending;
      if (active.signal.aborted || !leaseActive())
        return Promise.resolve(false);
      sequence += 1;
      pending = requestStop().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    detach() {
      attachment.detach();
      active.abort();
    },
    failedEnd() {
      settle?.(false);
    },
    ended(outcome, creditRefused) {
      settle?.(outcome === 'cancelled');
      if (creditRefused) releaseQueue?.(outcome, true);
      else releaseQueue?.(outcome);
      releaseQueue = undefined;
    },
  };
}
