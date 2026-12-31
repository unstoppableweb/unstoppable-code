import type { ProviderProcessSpawner } from '@canopy/desktop-shared/node/provider-process/spawn';
import { getExecutionHostPort } from '../../execution-host/utility-process-host';
import { createProviderProcessHostClient } from '@canopy/execution-engine/node/agent-host/process/provider-process-host/runner';

const client = createProviderProcessHostClient(() => getExecutionHostPort());

export const spawnProviderProcess: ProviderProcessSpawner = (request) =>
  client.spawn(request);

export function shutdownProviderProcessHost(): Promise<void> {
  return client.shutdown();
}
