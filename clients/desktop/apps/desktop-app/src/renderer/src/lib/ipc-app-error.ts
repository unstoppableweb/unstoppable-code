import { safeErrorProperty } from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  AppErrorSchema,
  attachOperationRetryAdvice,
  operationRetryAdviceFor,
  toOperationRetryAdvice,
  type AppError,
  type OperationRetryAdvice,
} from '@canopy/protocol/app-errors';

export function resolveIpcAppError(value: unknown): AppError | undefined {
  const carried = AppErrorSchema.safeParse(value);
  if (carried.success && carried.data.recordedBy !== undefined) {
    attachOperationRetryAdvice(carried.data, operationRetryAdviceFor(value));
    return carried.data;
  }
  const message = safeErrorProperty(value, 'message');
  if (typeof message !== 'string') return undefined;
  const parsed = AppErrorSchema.safeParse(window.appErrors?.resolve(message));
  const advice = carrierAdvice(message);
  if (typeof value === 'object' && value !== null)
    attachOperationRetryAdvice(value, advice);
  if (!parsed.success) return undefined;
  attachOperationRetryAdvice(parsed.data, advice);
  return parsed.data;
}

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
