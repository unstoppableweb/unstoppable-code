import { PrismaClient } from '../../generated/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg, { type PoolClient } from 'pg';

import { ProxyMeasuredPgClient } from './llm-proxy/pre-fetch';

import { loggerFor } from '@/lib/logger';

import {
  classifyDatabaseAvailabilityError,
  createReadinessResetPolicy,
  isTooManyConnectionsError,
  markPrismaDatabaseError,
  type DatabaseAvailabilityClassification,
  prismaResilienceExtension,
} from './prisma-resilience';

const log = loggerFor('database');

const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 5_000;
const DEFAULT_DB_POOL_MAX = 20;

function dbConnectionTimeoutMs(): number {
  const configured = Number(process.env.CANOPY_DB_POOL_CONNECTION_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? Math.ceil(configured)
    : DEFAULT_DB_CONNECTION_TIMEOUT_MS;
}

function dbPoolMax(): number {
  const configured = Number(process.env.CANOPY_DB_POOL_MAX);
  return Number.isFinite(configured) && configured > 0
    ? Math.max(1, Math.floor(configured))
    : DEFAULT_DB_POOL_MAX;
}

const POOL_CONFIG = {
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  idleTimeoutMillis: 30_000,
  maxLifetimeSeconds: 300,
} as const;

const READINESS_STATEMENT_TIMEOUT_MS = 1_000;
/**
 * A cold pod's first connect (TCP, TLS, auth) can pass a second on its own
 * (CAN-6096), so it gets its own budget; both stay under the probe's 3 s.
 */
const READINESS_CONNECT_TIMEOUT_MS = 1_500;
const READINESS_FAILURES_BEFORE_RESET = 3;
const POOL_RESET_COOLDOWN_MS = 30_000;

/**
 * The app's root client type. Its type arguments match the client that
 * `Prisma.TransactionClient` is built from, so relating the two (`tx ?? prisma`,
 * or `prisma` passed as a transaction client) is an identity check instead of a
 * delegate-by-delegate comparison of the whole schema, which cost the web
 * typecheck about 25 million instantiations and 2.5 GB.
 */
export type RootPrismaClient = PrismaClient<never, undefined>;

function isPrismaClient(value: unknown): value is RootPrismaClient {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, '$transaction') === 'function' &&
    typeof Reflect.get(value, '$disconnect') === 'function'
  );
}

function createManagedPrisma() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to initialize Prisma.');
  }
  const poolMax = dbPoolMax();
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    Client: ProxyMeasuredPgClient,
    ...POOL_CONFIG,
    max: poolMax,
    connectionTimeoutMillis: dbConnectionTimeoutMs(),
  });
  let establishedClientCount = 0;

  pool.on('connect', () => {
    establishedClientCount += 1;
  });
  pool.on('remove', () => {
    establishedClientCount = Math.max(0, establishedClientCount - 1);
  });

  pool.on('error', (error) => {
    log.error('database.pool_idle_client_error', {
      databaseFailure:
        classifyDatabaseAvailabilityError(error) ?? 'database_pool_error',
      error,
    });
  });

  const baseClient = new PrismaClient({ adapter: new PrismaPg(pool) });
  const extendedCandidate: unknown = baseClient.$extends(
    prismaResilienceExtension(),
  );
  if (!isPrismaClient(extendedCandidate)) {
    throw new Error('Prisma query extension returned an invalid client.');
  }
  const extendedClient = extendedCandidate;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      try {
        await baseClient.$disconnect();
      } finally {
        await pool.end();
      }
    })();
    return closePromise;
  };

  // Prisma's query extension callback does not expose whether it is running in
  // a transaction. Route every transaction form through the unextended base
  // client, so neither interactive nor sequential transaction statements can
  // be retried after an ambiguous connection failure. The conservative batch
  // behavior is safe because a retry outside the transaction boundary would
  // require replaying the entire transaction, which this extension never does.
  Object.defineProperty(extendedClient, '$transaction', {
    configurable: true,
    value: async (...args: unknown[]) => {
      try {
        return await Reflect.apply(baseClient.$transaction, baseClient, args);
      } catch (error) {
        markPrismaDatabaseError(error);
        throw error;
      }
    },
  });
  Object.defineProperty(extendedClient, '$disconnect', {
    configurable: true,
    value: close,
  });

  return {
    pool,
    baseClient,
    client: extendedClient,
    close,
    poolMax,
    establishedClientCount: () => establishedClientCount,
  };
}

type ManagedPrisma = ReturnType<typeof createManagedPrisma>;
interface PrismaGenerationRef {
  current: ManagedPrisma;
}

const globalForPrisma = globalThis as unknown as {
  prisma: ManagedPrisma['client'] | undefined;
  prismaGeneration: ManagedPrisma | undefined;
  prismaGenerationRef: PrismaGenerationRef | undefined;
};

const activeGenerationRef = globalForPrisma.prismaGenerationRef ?? {
  current: globalForPrisma.prismaGeneration ?? createManagedPrisma(),
};
const prismaFacade = new Proxy(activeGenerationRef.current.client, {
  get(_target, property) {
    const client = activeGenerationRef.current.client;
    const value: unknown = Reflect.get(client, property, client);
    return typeof value === 'function' ? value.bind(client) : value;
  },
});
export const prisma = globalForPrisma.prisma ?? prismaFacade;

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
  globalForPrisma.prismaGeneration = activeGenerationRef.current;
  globalForPrisma.prismaGenerationRef = activeGenerationRef;
}

const readinessResetPolicy = createReadinessResetPolicy({
  failureThreshold: READINESS_FAILURES_BEFORE_RESET,
  cooldownMs: POOL_RESET_COOLDOWN_MS,
});
let resetInFlight: Promise<void> | undefined;

async function closeGeneration(generation: ManagedPrisma): Promise<void> {
  await generation.close();
}

async function resetPrismaPool(
  classification: DatabaseAvailabilityClassification,
): Promise<void> {
  if (resetInFlight) {
    return resetInFlight;
  }

  resetInFlight = Promise.resolve().then(() => {
    const previousGeneration = activeGenerationRef.current;
    const nextGeneration = createManagedPrisma();

    activeGenerationRef.current = nextGeneration;
    if (process.env.NODE_ENV !== 'production') {
      globalForPrisma.prismaGeneration = activeGenerationRef.current;
    }

    log.warn('database.pool_reset', { databaseFailure: classification });

    void closeGeneration(previousGeneration).catch((error) => {
      log.error('database.pool_reset_cleanup_failed', { error });
    });
  });

  try {
    await resetInFlight;
  } finally {
    resetInFlight = undefined;
  }
}

async function selectOneWithStatementTimeout(
  generation: ManagedPrisma,
): Promise<void> {
  const { pool } = generation;
  let client: PoolClient | undefined;
  let released = false;
  let timedOut = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let waitingForFullPool = false;

  const releaseClient = (destroy = false): void => {
    if (!client || released) return;
    released = true;
    client.release(destroy || undefined);
  };

  let rejectTimeout: (error: Error) => void = () => undefined;
  const expire = (): void => {
    waitingForFullPool =
      client === undefined &&
      generation.establishedClientCount() >= generation.poolMax &&
      pool.idleCount === 0;
    timedOut = true;
    releaseClient(true);
    rejectTimeout(
      waitingForFullPool && client === undefined
        ? new Error('timeout exceeded when trying to connect')
        : Object.assign(new Error('Database readiness probe timed out.'), {
            code: 'ETIMEDOUT',
          }),
    );
  };

  const query = (async () => {
    const connectedClient = await pool.connect();
    if (timedOut) {
      connectedClient.release(waitingForFullPool ? undefined : true);
      return;
    }
    waitingForFullPool = false;
    client = connectedClient;
    // Connected within its budget: the queries now get theirs.
    clearTimeout(deadline);
    deadline = setTimeout(expire, READINESS_STATEMENT_TIMEOUT_MS);
    await client.query('BEGIN');
    await client.query(
      `SET LOCAL statement_timeout = ${READINESS_STATEMENT_TIMEOUT_MS}`,
    );
    await client.query('SELECT 1');
    await client.query('COMMIT');
  })();

  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
    deadline = setTimeout(expire, READINESS_CONNECT_TIMEOUT_MS);
  });

  try {
    await Promise.race([query, timeout]);
  } catch (error) {
    if (client && !timedOut && !released) {
      await client.query('ROLLBACK').catch(() => undefined);
    }
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline);
    releaseClient();
  }
}

/** Probe the current pool and self-heal it after sustained failures. */
export async function probeDatabaseReadiness(): Promise<
  { classification: DatabaseAvailabilityClassification } | undefined
> {
  try {
    await selectOneWithStatementTimeout(activeGenerationRef.current);
    readinessResetPolicy.recordSuccess();
    return undefined;
  } catch (error) {
    const classification =
      classifyDatabaseAvailabilityError(error) ?? 'database_unreachable';
    // 53300 still reports as unreachable, but resetting would add connections.
    const failureState =
      classification === 'database_pool_exhausted' ||
      isTooManyConnectionsError(error)
        ? { consecutiveFailures: 0, shouldReset: false }
        : readinessResetPolicy.recordFailure(Date.now());

    log.warn('database.readiness_failed', {
      databaseFailure: classification,
      consecutiveFailures: failureState.consecutiveFailures,
      error,
    });

    if (failureState.shouldReset) {
      await resetPrismaPool(classification);
    }

    return { classification };
  }
}
