export type DatabaseAvailabilityClassification =
  | 'database_connection_dead'
  | 'database_unreachable'
  | 'database_pool_exhausted';

const POOL_EXHAUSTED_MESSAGE = 'timeout exceeded when trying to connect';
/**
 * pg and pg-pool raise these without a code: a new connection that didn't
 * finish its handshake within the connection timeout, and a socket that closed
 * under an open connection.
 */
const CONNECTION_TIMEOUT_MESSAGE =
  'Connection terminated due to connection timeout';
const CONNECTION_TERMINATED_MESSAGE = 'Connection terminated unexpectedly';

export interface ReadinessResetPolicy {
  recordSuccess(): void;
  recordFailure(now: number): {
    consecutiveFailures: number;
    shouldReset: boolean;
  };
}

export function createReadinessResetPolicy(options: {
  failureThreshold: number;
  cooldownMs: number;
}): ReadinessResetPolicy {
  let consecutiveFailures = 0;
  let lastResetAt = Number.NEGATIVE_INFINITY;

  return {
    recordSuccess() {
      consecutiveFailures = 0;
    },
    recordFailure(now) {
      consecutiveFailures += 1;
      const failureCount = consecutiveFailures;
      const shouldReset =
        failureCount >= options.failureThreshold &&
        now - lastResetAt >= options.cooldownMs;

      if (shouldReset) {
        consecutiveFailures = 0;
        lastResetAt = now;
      }

      return { consecutiveFailures: failureCount, shouldReset };
    },
  };
}

const DEAD_CONNECTION_CODES = new Set([
  'P1017',
  '57P01',
  '08006',
  '08003',
  'ECONNRESET',
  'EPIPE',
]);

const UNREACHABLE_DATABASE_CODES = new Set([
  'P1001',
  'P1002',
  '08001',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

const UNAMBIGUOUS_DATABASE_CODES = new Set([
  'P1017',
  'P1001',
  'P1002',
  '57P01',
  '08006',
  '08003',
  '08001',
]);

const PERMANENT_PRISMA_WRITE_CODES = new Set([
  'P2000',
  'P2005',
  'P2006',
  'P2007',
  'P2011',
  'P2012',
  'P2013',
  'P2019',
  'P2020',
  'P2023',
]);

const databaseOriginClassifications = new WeakMap<
  object,
  DatabaseAvailabilityClassification
>();

const RETRYABLE_READ_OPERATIONS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

const NESTED_ERROR_KEYS = [
  'cause',
  'originalError',
  'error',
  'driverAdapterError',
  'meta',
] as const;

function stringCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }

  for (const key of ['code', 'errno', 'sqlState', 'originalCode'] as const) {
    const code = Reflect.get(value, key);
    if (typeof code === 'string') {
      return code.toUpperCase();
    }
  }

  return undefined;
}

/** Postgres too_many_connections: a fresh pool would only open more of them. */
export function isTooManyConnectionsError(error: unknown): boolean {
  return stringCode(error) === '53300';
}

/** True when replaying the same Prisma write payload cannot succeed. */
export function isPermanentPrismaWriteError(error: unknown): boolean {
  const code = stringCode(error);
  return code !== undefined && PERMANENT_PRISMA_WRITE_CODES.has(code);
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function errorMessage(value: object): string | undefined {
  const message = Reflect.get(value, 'message');
  return typeof message === 'string' ? message : undefined;
}

function hasUnambiguousDatabaseSignal(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();

  while (pending.length > 0) {
    const candidate = pending.shift();
    if (!isObject(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);

    const code = stringCode(candidate);
    if (code && UNAMBIGUOUS_DATABASE_CODES.has(code)) return true;
    const message = errorMessage(candidate);
    if (
      message?.includes(POOL_EXHAUSTED_MESSAGE) ||
      message?.includes(CONNECTION_TIMEOUT_MESSAGE) ||
      message?.includes(CONNECTION_TERMINATED_MESSAGE)
    ) {
      return true;
    }

    const adapterKind = Reflect.get(candidate, 'kind');
    if (
      adapterKind === 'ConnectionClosed' ||
      adapterKind === 'DatabaseNotReachable' ||
      adapterKind === 'SocketTimeout'
    ) {
      return true;
    }

    for (const key of NESTED_ERROR_KEYS) {
      pending.push(Reflect.get(candidate, key));
    }
  }

  return false;
}

function markDatabaseOrigin(
  error: unknown,
  classification: DatabaseAvailabilityClassification,
): void {
  if (isObject(error)) {
    databaseOriginClassifications.set(error, classification);
  }
}

/** Mark a connection failure at a known Prisma boundary without retrying it. */
export function markPrismaDatabaseError(error: unknown): void {
  const classification = classifyDatabaseAvailabilityError(error);
  if (classification !== undefined) {
    markDatabaseOrigin(error, classification);
  }
}

/** Classify only errors that mean the database connection is unusable. */
export function classifyDatabaseAvailabilityError(
  error: unknown,
): DatabaseAvailabilityClassification | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();

  while (pending.length > 0) {
    const candidate = pending.shift();
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      seen.has(candidate)
    ) {
      continue;
    }
    seen.add(candidate);

    const message = errorMessage(candidate);
    if (message?.includes(POOL_EXHAUSTED_MESSAGE)) {
      return 'database_pool_exhausted';
    }
    if (message?.includes(CONNECTION_TIMEOUT_MESSAGE)) {
      return 'database_unreachable';
    }
    if (message?.includes(CONNECTION_TERMINATED_MESSAGE)) {
      return 'database_connection_dead';
    }

    const code = stringCode(candidate);
    if (code && DEAD_CONNECTION_CODES.has(code)) {
      return 'database_connection_dead';
    }
    if (code && UNREACHABLE_DATABASE_CODES.has(code)) {
      return 'database_unreachable';
    }

    const adapterKind = Reflect.get(candidate, 'kind');
    if (adapterKind === 'ConnectionClosed') {
      return 'database_connection_dead';
    }
    if (
      adapterKind === 'DatabaseNotReachable' ||
      adapterKind === 'SocketTimeout'
    ) {
      return 'database_unreachable';
    }

    for (const key of NESTED_ERROR_KEYS) {
      pending.push(Reflect.get(candidate, key));
    }
  }

  return undefined;
}

/**
 * Classify a route failure only when it is known to have come from Prisma.
 *
 * Prisma codes, Postgres SQLSTATEs, and adapter error kinds identify their
 * source on their own. Bare Node socket errnos do not: an ECONNRESET from GCS
 * or another HTTP dependency must not become a `database_unavailable` 503.
 * The query extension marks those otherwise ambiguous errors at the database
 * boundary before they can reach an instrumented route.
 */
export function classifyDatabaseRequestError(
  error: unknown,
): DatabaseAvailabilityClassification | undefined {
  const structuralClassification = classifyDatabaseAvailabilityError(error);
  if (
    structuralClassification !== undefined &&
    hasUnambiguousDatabaseSignal(error)
  ) {
    return structuralClassification;
  }
  if (!isObject(error)) return undefined;
  return databaseOriginClassifications.get(error);
}

export async function executeWithPrismaReadRetry<T>(options: {
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<T>;
  inInteractiveTransaction: boolean;
}): Promise<T> {
  const { operation, args, query, inInteractiveTransaction } = options;

  try {
    return await query(args);
  } catch (error) {
    const classification = classifyDatabaseAvailabilityError(error);
    markPrismaDatabaseError(error);
    // A connection error after a mutation cannot tell us whether the write
    // committed. Retrying it could duplicate the write, so only reads qualify.
    // A statement inside a lost interactive transaction cannot be recovered by
    // retrying that statement on another connection either.
    if (
      inInteractiveTransaction ||
      !RETRYABLE_READ_OPERATIONS.has(operation) ||
      classification === undefined ||
      classification === 'database_pool_exhausted'
    ) {
      throw error;
    }

    // Exactly one retry. pg discards the failed client, so this attempt checks
    // out a fresh connection from the pool.
    try {
      return await query(args);
    } catch (retryError) {
      markPrismaDatabaseError(retryError);
      throw retryError;
    }
  }
}

/** Prisma query extension applied to all model operations outside an ITX. */
export function prismaResilienceExtension() {
  return {
    name: 'database-read-resilience',
    query: {
      $allOperations({
        operation,
        args,
        query,
      }: {
        operation: string;
        args: unknown;
        query: (args: unknown) => Promise<unknown>;
      }) {
        return executeWithPrismaReadRetry({
          operation,
          args,
          query,
          inInteractiveTransaction: false,
        });
      },
    },
  };
}
