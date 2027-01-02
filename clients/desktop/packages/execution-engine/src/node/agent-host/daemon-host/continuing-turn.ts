import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import {
  DaemonAgentTurnRefusedError,
  type DaemonAgentHarnessOutcome,
  type DaemonAgentTurnHarness,
} from './server';

type RunInput = Parameters<DaemonAgentTurnHarness['run']>[0];
type Steering = Parameters<NonNullable<RunInput['bindSteering']>>[0];
type LaunchMode = NonNullable<
  WorkerAgentTurnRunParams['launch']
>['approval']['mode'];

export interface TurnContinuation {
  readonly toolUseId: string;
  onDelivered?(done: () => void): void;
  prepare(
    params: WorkerAgentTurnRunParams,
    sessionId: string | null,
    signal: AbortSignal,
  ): Promise<WorkerAgentTurnRunParams>;
}

export interface TurnContinuations {
  watch(
    params: WorkerAgentTurnRunParams,
    asked: (continuation: TurnContinuation) => void,
  ): () => void;
  delivered?(requestId: string): boolean;
  resultTaken?(
    scope: WorkerAgentTurnRunParams['scope'],
    toolUseId: string,
  ): boolean;
}

export const TURN_CONTINUATION_FAILED_MESSAGE =
  "The requested tools were turned on, but the chat couldn't go on by itself. Send “Continue” to try again.";

export const TURN_CONTINUES = new Error('The turn goes on with other tools.');

const RESULT_DELIVERY_MS = 5_000;
const SEGMENTS_MAX = 16;

function sessionNamedBy(payload: unknown): string | undefined {
  if (!isRecord(payload) || typeof payload.parent_thread_id === 'string')
    return undefined;
  const id =
    payload.type === 'thread.started' ? payload.thread_id : payload.session_id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function deliversToolResult(
  payload: unknown,
  toolUseId: string,
): boolean {
  if (!isRecord(payload)) return false;
  if (payload.type === 'item.completed')
    return (
      isRecord(payload.item) && `codex-${String(payload.item.id)}` === toolUseId
    );
  const content = isRecord(payload.message)
    ? payload.message.content
    : undefined;
  return (
    payload.type === 'user' &&
    Array.isArray(content) &&
    content.some(
      (block) =>
        isRecord(block) &&
        block.type === 'tool_result' &&
        block.tool_use_id === toolUseId,
    )
  );
}

function steeringOnce(): {
  readonly bound: Promise<Steering | undefined>;
  readonly settle: (steering?: Steering) => void;
} {
  let settle: (steering?: Steering) => void = () => undefined;
  const bound = new Promise<Steering | undefined>((resolve) => {
    settle = resolve;
  });
  return { bound, settle };
}

export function continuingTurnHarness<Harness extends DaemonAgentTurnHarness>(
  harness: Harness,
  continuations: TurnContinuations,
): Harness {
  const run = async (input: RunInput): Promise<DaemonAgentHarnessOutcome> => {
    let { params, session } = input;
    let accepted = false;
    let steering: Steering | undefined;
    const steerable = (): Steering => {
      if (!steering) throw new Error('The turn is between two segments.');
      return steering;
    };
    const withdraw = (
      attemptId: string,
    ): ReturnType<NonNullable<Steering['withdraw']>> => {
      const current = steerable();
      if (!current.withdraw) throw new Error('This turn takes nothing back.');
      return current.withdraw(attemptId);
    };
    let chosenMode: LaunchMode | undefined;
    let live = false;
    let opened = steeringOnce();
    for (let segment = 1; ; segment += 1) {
      const cut = new AbortController();
      let next: TurnContinuation | undefined;
      let sessionId: string | null = null;
      let held: Parameters<RunInput['emit']>[0] | undefined;
      let limit: ReturnType<typeof setTimeout> | undefined;
      const unwatch = continuations.watch(params, (continuation) => {
        if (next || segment >= SEGMENTS_MAX) return;
        next = continuation;
        continuation.onDelivered?.(() => cut.abort(TURN_CONTINUES));
        limit = setTimeout(() => cut.abort(TURN_CONTINUES), RESULT_DELIVERY_MS);
        limit.unref?.();
      });
      let outcome: DaemonAgentHarnessOutcome;
      if (segment > 1 && chosenMode && params.launch)
        params = {
          ...params,
          launch: {
            ...params.launch,
            approval: { ...params.launch.approval, mode: chosenMode },
          },
        };
      live = true;
      opened = steeringOnce();
      try {
        outcome = await harness.run({
          ...input,
          params,
          session,
          ...(segment > 1 && { continues: true as const }),
          signal: AbortSignal.any([input.signal, cut.signal]),
          accepted: () => {
            if (accepted) return;
            accepted = true;
            input.accepted();
          },
          bindSteering: (bound) => {
            const first = steering === undefined;
            steering = bound;
            opened.settle(bound);
            if (!first) return;
            input.bindSteering?.({
              setApprovalMode: async (mode) => {
                chosenMode = mode;
                if (live) await (await opened.bound)?.setApprovalMode?.(mode);
              },
              target: () => steering?.target(),
              steer: (message) => steerable().steer(message),
              ...(bound.withdraw && {
                withdraw: (attemptId): ReturnType<typeof withdraw> =>
                  withdraw(attemptId),
              }),
            });
          },
          emit: (frame) => {
            if (frame.kind !== 'transcript') return input.emit(frame);
            sessionId = sessionNamedBy(frame.payload) ?? sessionId;
            if (next && frame.terminal) {
              held = frame;
              return;
            }
            if (cut.signal.aborted) return;
            input.emit(frame);
            if (next && deliversToolResult(frame.payload, next.toolUseId))
              cut.abort(TURN_CONTINUES);
          },
        });
      } finally {
        live = false;
        opened.settle();
        clearTimeout(limit);
        unwatch();
      }
      if (!next || input.signal.aborted) {
        if (held) input.emit(held);
        return outcome;
      }
      try {
        params = await next.prepare(params, sessionId, input.signal);
        session = {
          providerSessionId: params.launch?.session.providerSessionId ?? null,
        };
        const refusal = await harness.prepare?.(params, input.signal);
        if (refusal) throw new Error(refusal);
      } catch (error) {
        if (input.signal.aborted) return 'cancelled';
        throw error instanceof DaemonAgentTurnRefusedError
          ? error
          : new DaemonAgentTurnRefusedError(TURN_CONTINUATION_FAILED_MESSAGE);
      }
    }
  };
  return { ...harness, run };
}
