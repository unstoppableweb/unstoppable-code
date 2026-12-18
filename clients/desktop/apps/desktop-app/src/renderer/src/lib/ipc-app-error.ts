import { safeErrorProperty } from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  AppErrorSchema,
  attachOperationRetryAdvice,
  operationRetryAdviceFor,
  toOperationRetryAdvice,
  type AppError,
  type OperationRetryAdvice,
} from '@canopy/protocol/app-errors';

/**
 * The shape main built for a caught IPC rejection, matched by message text.
 * Best effort: same-message failures resolve to the newest shape, and expiry or
 * eviction cause misses, so use this only for recording and presentation, never
 * authorization or correctness-critical branching. A miss returns undefined; a
 * bridge failure throws to the guard in `resolveClientAppError`.
 */
export function resolveIpcAppError(value: unknown): AppError | undefined {
  // A failure main already recorded, carried by a resolved result as its
  // `appError`: it is its own shape, and no rejection cache holds it.
  const carried = AppErrorSchema.safeParse(value);
  if (carried.success && carried.data.recordedBy !== undefined) {
    attachOperationRetryAdvice(carried.data, operationRetryAdviceFor(value));
    return carried.data;
  }
  const message = safeErrorProperty(value, 'message');
  if (typeof message !== 'string') return undefined;
  const parsed = AppErrorSchema.safeParse(window.appErrors?.resolve(message));
  const advice = carrierAdvice(message);
  // The caught value keeps the advice too, for a `toAppError` that classifies
  // it without this resolver, and for a carrier with no shape.
  if (typeof value === 'object' && value !== null)
    attachOperationRetryAdvice(value, advice);
  if (!parsed.success) return undefined;
  attachOperationRetryAdvice(parsed.data, advice);
  return parsed.data;
}

/**
 * The carrier's retry advice, so a shared banner offers Try again only when
 * the operation allows it (CAN-8617). Preload drops the advice when
 * same-message failures disagree; that conflict fails closed, while a message
 * that never carried advice keeps the banner's default.
 */
function carrierAdvice(message: string): OperationRetryAdvice | undefined {
  const appErrors = window.appErrors;
  if (typeof appErrors?.resolveOperationFailure !== 'function')
    return undefined;
  const advice = toOperationRetryAdvice(
    appErrors.resolveOperationFailure(message),
  );
  if (advice) return advice;
  return appErrors.hasConflictingOperationFailures?.(message) === true
    ? { retry: 'unknown' }
    : undefined;
}
