import {
  AGENT_HOST_REQUEST_LONG_WAIT_MAX_MS,
  type AgentHostRequestBroker,
} from '@canopy/core-runtime/node/agent/host-requests';
import type {
  WorkerAgentCopilotSignInAnswer,
  WorkerAgentCopilotSignInRequest,
} from '@canopy/protocol/canopy-core';

const CHECK_MS = 10_000;
const LEND_MS = 45_000;

type Call = WorkerAgentCopilotSignInRequest['call'];
type Answer = WorkerAgentCopilotSignInAnswer;

export type DaemonCopilotLentAccess = Extract<Answer, { state: 'lent' }>;
export type DaemonCopilotLendRefusal = Extract<
  Answer,
  { state: 'unavailable' }
>;

export interface DaemonCopilotLender {
  readonly lends: () => boolean;
  readonly check: (
    signal: AbortSignal,
  ) => Promise<'ready' | DaemonCopilotLendRefusal | undefined>;
  readonly lend: (
    signal: AbortSignal,
  ) => Promise<DaemonCopilotLentAccess | DaemonCopilotLendRefusal | undefined>;
  readonly untilEnded: (
    generation: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly onLost: (listener: () => void) => () => void;
}

export function deferredCopilotLender(
  current: () => DaemonCopilotLender | undefined,
): DaemonCopilotLender {
  return {
    lends: () => current()?.lends() === true,
    check: (signal) => current()?.check(signal) ?? Promise.resolve(undefined),
    lend: (signal) => current()?.lend(signal) ?? Promise.resolve(undefined),
    untilEnded: (generation, signal) =>
      current()?.untilEnded(generation, signal) ?? Promise.resolve(),
    onLost: (listener) =>
      current()?.onLost(listener) ?? ((): void => undefined),
  };
}

export function createDaemonCopilotLender(
  broker: Pick<
    AgentHostRequestBroker,
    'onOwnerLost' | 'ownerLendsCopilotSignIn' | 'raise'
  >,
): DaemonCopilotLender {
  const ask = async (
    call: Call,
    signal: AbortSignal,
    options: Parameters<typeof broker.raise>[2],
  ): Promise<Answer | 'late' | undefined> => {
    signal.throwIfAborted();
    if (!broker.ownerLendsCopilotSignIn()) return undefined;
    const lost = new AbortController();
    const forget = broker.onOwnerLost(() => lost.abort());
    try {
      const result = await broker.raise(
        { kind: 'owner.copilot.signIn', call },
        AbortSignal.any([signal, lost.signal]),
        options,
      );
      return result.status === 'copilot.signIn' ? result.answer : undefined;
    } catch (error) {
      signal.throwIfAborted();
      return Reflect.get(Object(error), 'name') === 'TimeoutError'
        ? 'late'
        : undefined;
    } finally {
      forget();
    }
  };
  return {
    lends: () => broker.ownerLendsCopilotSignIn(),
    check: async (signal) => {
      const answer = await ask({ op: 'check' }, signal, {
        deadlineMs: CHECK_MS,
      });
      if (typeof answer !== 'object') return undefined;
      if (answer.state === 'ready') return 'ready';
      return answer.state === 'unavailable' ? answer : undefined;
    },
    lend: async (signal) => {
      const answer = await ask({ op: 'lend' }, signal, { deadlineMs: LEND_MS });
      return typeof answer === 'object' &&
        (answer.state === 'lent' || answer.state === 'unavailable')
        ? answer
        : undefined;
    },
    untilEnded: async (generation, signal) => {
      let answer: Awaited<ReturnType<typeof ask>>;
      do
        answer = await ask({ op: 'hold', generation }, signal, {
          waitsLong: true,
          deadlineMs: AGENT_HOST_REQUEST_LONG_WAIT_MAX_MS,
        });
      while (answer === 'late');
    },
    onLost: (listener) => broker.onOwnerLost(listener),
  };
}
