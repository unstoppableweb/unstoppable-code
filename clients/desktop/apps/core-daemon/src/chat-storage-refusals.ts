import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { DerivedChatStorageConfinementTransientError } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import type {
  CanopyErrorPayload,
  CanopyInstructionDefinition,
} from '@canopy/protocol/canopy-core';
import { unwrapCauseChain } from './chat-host-reads';

type AnsweredOperation = Pick<
  CanopyInstructionDefinition,
  'idempotency' | 'error'
>;

const RETRIES: Readonly<
  Record<AnsweredOperation['idempotency'], CanopyErrorPayload['retry']>
> = {
  keyed: { kind: 'same_idempotency_key', delayMs: 1_000 },
  inherent: { kind: 'same_request', delayMs: 1_000 },
  none: { kind: 'never' },
};

export function chatStorageRefusalIn(
  error: unknown,
):
  | ChatScopePathEscapeError
  | DerivedChatStorageConfinementTransientError
  | undefined {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) return undefined;
    if (
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DerivedChatStorageConfinementTransientError
    )
      return candidate;
  }
  return undefined;
}

export function isChatStorageEscape(error: unknown): boolean {
  return chatStorageRefusalIn(error) instanceof ChatScopePathEscapeError;
}

function answersFor(
  refusal: NonNullable<ReturnType<typeof chatStorageRefusalIn>>,
  idempotency: AnsweredOperation['idempotency'],
): readonly CanopyErrorPayload[] {
  if (refusal instanceof ChatScopePathEscapeError)
    return [
      {
        kind: 'invalid_argument',
        message: 'Invalid chat scope identifier.',
        retry: { kind: 'never' },
      },
    ];
  return [RETRIES[idempotency], RETRIES.none].map((retry) => ({
    kind: 'unavailable',
    message: 'Chat storage is temporarily unavailable.',
    retry,
  }));
}

export function chatStorageRefusalError(
  error: unknown,
  operation?: AnsweredOperation,
): CanopyOperationError | undefined {
  const refusal = chatStorageRefusalIn(error);
  if (refusal === undefined) return undefined;
  const answer = answersFor(refusal, operation?.idempotency ?? 'inherent').find(
    (payload) =>
      operation === undefined || operation.error.safeParse(payload).success,
  );
  return answer && new CanopyOperationError(answer, error);
}

function answering<Args extends readonly unknown[], Result>(
  run: (...args: Args) => Result | Promise<Result>,
  operation: AnsweredOperation | undefined,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    try {
      return await run(...args);
    } catch (error) {
      throw chatStorageRefusalError(error, operation) ?? error;
    }
  };
}

export function withChatStorageRefusals(module: RuntimeModule): RuntimeModule {
  const { definitions, handlers } = module;
  return {
    ...module,
    handlers: {
      queries: Object.fromEntries(
        Object.entries(handlers.queries).map(([name, run]) => [
          name,
          answering(run, definitions.queries[name]),
        ]),
      ),
      instructions: Object.fromEntries(
        Object.entries(handlers.instructions).map(([name, run]) => [
          name,
          answering(run, definitions.instructions[name]),
        ]),
      ),
      streams: Object.fromEntries(
        Object.entries(handlers.streams).map(([name, run]) => [
          name,
          answering(run, definitions.streams[name]),
        ]),
      ),
    },
  };
}
