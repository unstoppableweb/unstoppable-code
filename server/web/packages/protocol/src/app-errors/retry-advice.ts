import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  type CanopyRetryDirective,
} from '../canopy-core/errors';
import { safeErrorProperty } from './ipc-rejection';

export interface OperationRetryAdvice {
  readonly retry: CanopyRetryDirective['kind'] | 'unknown';
  readonly effects?: 'none' | 'unknown';
}

export function operationAllowsTryAgain(advice: OperationRetryAdvice): boolean {
  return advice.retry === 'same_request' && advice.effects !== 'unknown';
}

const CarriedFailureSchema = z.object({
  retry: z.object({
    kind: z.enum([
      'never',
      'same_request',
      'same_idempotency_key',
      'after_refresh',
    ]),
  }),
  effects: z.unknown().optional(),
});

function effectsClaim(claim: unknown): 'none' | 'unknown' | undefined {
  if (claim === undefined) return undefined;
  return claim === 'none' ? 'none' : 'unknown';
}

function payloadAdvice(payload: unknown): OperationRetryAdvice | undefined {
  const parsed = CanopyErrorPayloadSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  const { details, retry } = parsed.data;
  const effects = effectsClaim(
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? details.effects
      : undefined,
  );
  return effects === undefined
    ? { retry: retry.kind }
    : { retry: retry.kind, effects };
}

const OPERATION_RETRY_ADVICE = Symbol.for('canopy.operationRetryAdvice');

const AttachedAdviceSchema = z.object({
  retry: z.enum([
    'never',
    'same_request',
    'same_idempotency_key',
    'after_refresh',
    'unknown',
  ]),
  effects: z.enum(['none', 'unknown']).optional(),
});

function attachedAdvice(value: unknown): OperationRetryAdvice | undefined {
  const parsed = AttachedAdviceSchema.safeParse(
    safeErrorProperty(value, OPERATION_RETRY_ADVICE),
  );
  if (!parsed.success) return undefined;
  const { retry, effects } = parsed.data;
  return effects === undefined ? { retry } : { retry, effects };
}

export function readOperationRetryAdvice(
  value: unknown,
): OperationRetryAdvice | undefined {
  try {
    const attached = attachedAdvice(value);
    if (attached) return attached;
    const fromPayload = payloadAdvice(safeErrorProperty(value, 'payload'));
    if (fromPayload) return fromPayload;
    const relayed = CarriedFailureSchema.safeParse(
      safeErrorProperty(value, 'operationFailure'),
    );
    if (!relayed.success) return undefined;
    return {
      retry: relayed.data.retry.kind,
      effects: effectsClaim(relayed.data.effects) ?? 'unknown',
    };
  } catch {
    return undefined;
  }
}

export function toOperationRetryAdvice(
  failure: unknown,
): OperationRetryAdvice | undefined {
  try {
    const parsed = CarriedFailureSchema.safeParse(failure);
    if (!parsed.success) return undefined;
    const effects = effectsClaim(parsed.data.effects);
    return effects === undefined
      ? { retry: parsed.data.retry.kind }
      : { retry: parsed.data.retry.kind, effects };
  } catch {
    return undefined;
  }
}

export function attachOperationRetryAdvice(
  target: object,
  advice: OperationRetryAdvice | undefined,
): void {
  if (advice === undefined) return;
  try {
    Object.defineProperty(target, OPERATION_RETRY_ADVICE, {
      value: advice,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {}
}

export function operationRetryAdviceFor(
  error: unknown,
): OperationRetryAdvice | undefined {
  return attachedAdvice(error);
}
