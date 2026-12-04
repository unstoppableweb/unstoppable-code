import { Prisma } from '../../generated/client';
import { prisma } from './prisma';

export const SERIALIZABLE = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
} as const;

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 50;

export interface SerializationRetryOptions {
  /** Additional domain conflict that requires retrying the complete transaction. */
  retryableConflict?: (error: unknown) => boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.code === 'string' ? error.code : null;
}

export function isUniqueConstraintError(error: unknown): boolean {
  return errorCode(error) === 'P2002';
}

function isAdapterConflict(adapterError: unknown): boolean {
  if (!isRecord(adapterError)) return false;
  const cause = adapterError.cause;
  if (!isRecord(cause)) return false;
  return (
    cause.kind === 'TransactionWriteConflict' ||
    cause.code === '40001' ||
    cause.code === '40P01' ||
    cause.originalCode === '40001' ||
    cause.originalCode === '40P01'
  );
}

function adapterCode(adapterError: unknown): unknown {
  if (!isRecord(adapterError) || !isRecord(adapterError.cause)) return null;
  return adapterError.cause.originalCode ?? adapterError.cause.code;
}

/**
 * Detect Prisma's interactive transaction errors (P2028): the transaction
 * couldn't start in time, waiting for a pooled connection, or expired.
 * Either way it rolled back.
 */
export function isTransactionTimeout(error: unknown): boolean {
  return errorCode(error) === 'P2028';
}

/** Detect a NOWAIT row lock that another transaction holds (55P03 only). */
export function isLockNotAvailable(error: unknown): boolean {
  if (!isRecord(error)) return false;
  // A raw pg error carries it directly; Prisma wraps it in the adapter error.
  if (errorCode(error) === '55P03' || adapterCode(error) === '55P03')
    return true;
  return (
    isRecord(error.meta) &&
    adapterCode(error.meta.driverAdapterError) === '55P03'
  );
}

/** Detect Prisma and driver-adapter serialization/deadlock aborts. */
export function isWriteConflict(error: unknown): boolean {
  if (errorCode(error) === 'P2034' || isAdapterConflict(error)) return true;
  if (!isRecord(error) || !isRecord(error.meta)) return false;
  return isAdapterConflict(error.meta.driverAdapterError);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Retry a complete serializable operation from scratch after an SSI abort.
 * Callbacks must be safe to replay. In particular, any future no-idempotency-key
 * `grantOnDemand` caller must re-check its grant predicate under the owner lock
 * and return zero when another attempt has already committed the grant.
 */
export async function withSerializationRetry<T>(
  operation: () => Promise<T>,
  options: SerializationRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isWriteConflict(error) && !options.retryableConflict?.(error))
        throw error;
      lastError = error;
      if (attempt < maxAttempts && baseDelayMs > 0) {
        await delay(baseDelayMs * (attempt + Math.random()));
      }
    }
  }

  throw lastError;
}

/** Open and retry one complete SERIALIZABLE transaction. */
export function runSerializableWrite<T>(
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: SerializationRetryOptions,
): Promise<T> {
  return withSerializationRetry(
    () => prisma.$transaction(write, SERIALIZABLE),
    options,
  );
}
