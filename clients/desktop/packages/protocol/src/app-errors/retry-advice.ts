import { z } from 'zod';
import {
  CanopyErrorPayloadSchema,
  type CanopyRetryDirective,
} from '../canopy-core/errors';
import { safeErrorProperty } from './ipc-rejection';

/**
 * What a failed operation said may happen next (CAN-8617): its retry
 * directive's kind and, when it made a claim, whether it had effects. Shared
 * UI reads it to decide whether a plain Try again is safe; AppError recovery
 * only presents. `unknown` is a host's marker for advice it had but can't
 * attribute (same-message failures that disagreed), so it fails closed.
 */
export interface OperationRetryAdvice {
  readonly retry: CanopyRetryDirective['kind'] | 'unknown';
  readonly effects?: 'none' | 'unknown';
}

/**
 * Only a same-request retry is one a Try again can repeat as is, and an
 * operation that says its effects are unknown may already have applied. An
 * absent effects claim is not a claim of effects: the directive alone says
 * the same request is safe to send again.
 */
export function operationAllowsTryAgain(advice: OperationRetryAdvice): boolean {
  return advice.retry === 'same_request' && advice.effects !== 'unknown';
}

/**
 * Only the directive's kind decides a Try again, so carried advice is read by
 * kind: a paired computer's relayed directive never names its refresh
 * resource, and an unreadable effects claim must not drop the directive.
 */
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

/** Main's carrier rule: a claim other than `none` reads as `unknown`. */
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

/**
 * Advice rides on the error it describes, never in a lookup that can evict or
 * collide. Non-enumerable, like `IPC_RESTORED_APP_ERROR`: the AppError's
 * keys, JSON, strict parse, telemetry and equality stay the schema's. A copy
 * that drops it (JSON, IPC, a re-parse) behaves as before; `toAppError` and
 * the handler carry it onto the copies they make.
 */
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

/**
 * Advice on a caught value: advice a host already attached (an AppError being
 * copied, or a caught error the renderer resolved), a daemon payload
 * (`payload`) or a paired computer's relayed advice (`operationFailure`).
 * Relayed advice crosses without its effects claim, so a missing one reads as
 * `unknown`.
 */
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

/**
 * A carrier's operation failure (`IpcOperationFailure`), as a host lookup
 * returns it. The carrier keeps an absent effects claim absent.
 */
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

/**
 * Puts advice on the AppError built or restored for the failure, or on a
 * caught value `toAppError` will classify. A no-op without advice, and best
 * effort on a value that can't take it.
 */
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
  } catch {
    // A frozen caught value keeps today's behavior.
  }
}

/**
 * The advice carried by this error (or a caught value a host attached it to),
 * if any. A miss proves nothing about the failure; callers keep their behavior
 * from before.
 */
export function operationRetryAdviceFor(
  error: unknown,
): OperationRetryAdvice | undefined {
  return attachedAdvice(error);
}
