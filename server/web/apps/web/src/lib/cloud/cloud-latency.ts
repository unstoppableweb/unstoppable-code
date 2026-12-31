import { AsyncLocalStorage } from 'node:async_hooks';
import { getRequestLog } from '@/lib/observability/request-context';

const journey = new AsyncLocalStorage<string | undefined>();
type Fields = Readonly<Record<string, string | number | boolean | undefined>>;

export function cloudLatencyContext<T>(
  request: Request,
  operation: () => T,
): T {
  const id =
    request.headers.get('x-cloud-turn-request-id') ??
    new URL(request.url).searchParams.get('x-cloud-turn-request-id');
  return journey.run(
    id !== null && /^[A-Za-z0-9-]{1,128}$/.test(id) ? id : undefined,
    operation,
  );
}

export function recordCloudLatency(phase: string, fields: Fields): void {
  const clientRequestId = journey.getStore();
  try {
    getRequestLog().info('cloud.agent_latency', {
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...fields,
      phase,
    });
  } catch {}
}

export async function measureCloudLatency<T>(
  phase: string,
  fields: Fields,
  operation: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  let outcome = 'error';
  try {
    const result = await operation();
    outcome = 'ok';
    return result;
  } finally {
    recordCloudLatency(phase, {
      ...fields,
      outcome,
      durationMs: performance.now() - started,
    });
  }
}
