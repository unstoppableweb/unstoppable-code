import { EndpointAliasError } from '@canopy/core-platform/endpoints';
import type { PlatformEndpointServices } from '@canopy/core-runtime';

const CHECK_INTERVAL_MS = 5_000;

type EndpointState = Awaited<ReturnType<PlatformEndpointServices['probe']>>;

export interface HeldFolderWaitOptions {
  readonly dataRoot: string;
  readonly endpoints: PlatformEndpointServices;
  readonly signal: AbortSignal;
  readonly onWaiting: (
    observed: Extract<EndpointState, { state: 'live' | 'ambiguous' }>,
  ) => void;
  readonly intervalMs?: number;
}

function endpointProbe(
  endpoints: PlatformEndpointServices,
  dataRoot: string,
): () => Promise<EndpointState> {
  const request = { dataRoot, endpointName: 'core' };
  if (endpoints.semantics === 'filesystem-socket') {
    const address = endpoints.address(request);
    return () => endpoints.probe(address);
  }
  const address = endpoints.address(request);
  return () => endpoints.probe(address);
}

async function observe(
  probe: () => Promise<EndpointState>,
): Promise<EndpointState> {
  try {
    return await probe();
  } catch (error) {
    if (!(error instanceof EndpointAliasError)) throw error;
    return { state: 'ambiguous', reason: error.message };
  }
}

export async function dataFolderIsFree(
  endpoints: PlatformEndpointServices,
  dataRoot: string,
): Promise<boolean> {
  const observed = await observe(endpointProbe(endpoints, dataRoot));
  return observed.state === 'absent';
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

export async function waitForFreeDataFolder({
  dataRoot,
  endpoints,
  signal,
  onWaiting,
  intervalMs = CHECK_INTERVAL_MS,
}: HeldFolderWaitOptions): Promise<'free' | 'stopped'> {
  const probe = endpointProbe(endpoints, dataRoot);
  let refusedBefore = false;
  const reported = new Set<EndpointState['state']>();
  while (!signal.aborted) {
    const observed = await observe(probe);
    if (signal.aborted) break;
    if (observed.state === 'absent') return 'free';
    if (observed.state === 'refused') {
      if (refusedBefore) return 'free';
      refusedBefore = true;
    } else {
      refusedBefore = false;
      if (!reported.has(observed.state)) onWaiting(observed);
      reported.add(observed.state);
    }
    await pause(intervalMs, signal);
  }
  return 'stopped';
}
