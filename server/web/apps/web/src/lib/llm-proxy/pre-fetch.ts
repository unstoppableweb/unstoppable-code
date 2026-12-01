import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from 'pg';

interface PreFetchMeasurement {
  startedAt: number;
  dbRoundTrips: number;
  finished: boolean;
}

const measurements = new AsyncLocalStorage<PreFetchMeasurement>();

export function measureProxyPreFetch<T>(run: () => T): T {
  if (measurements.getStore()) return run();
  return measurements.run(
    { startedAt: performance.now(), dbRoundTrips: 0, finished: false },
    run,
  );
}

export function finishProxyPreFetch(): {
  dbRoundTrips: number;
  preFetchMs: number;
} {
  const measurement = measurements.getStore();
  if (!measurement) throw new Error('Missing LLM proxy measurement context');
  measurement.finished = true;
  return {
    dbRoundTrips: measurement.dbRoundTrips,
    preFetchMs: performance.now() - measurement.startedAt,
  };
}

// Count at the driver boundary: Prisma relation loading and interactive
// transactions can each issue multiple SQL commands for one service call.
export class ProxyMeasuredPgClient extends Client {
  override query: Client['query'] = new Proxy(super.query, {
    apply(target, thisArg, args) {
      const measurement = measurements.getStore();
      if (measurement && !measurement.finished) measurement.dbRoundTrips += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });
}
