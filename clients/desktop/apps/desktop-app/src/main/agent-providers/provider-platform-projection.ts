import type { CanopyQueryOptions } from '@canopy/core-runtime';
import {
  WORKER_AGENT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerAgentProviderId,
  type WorkerAgentProviderPlatformGetParams,
  type WorkerAgentProviderPlatformGetResult,
} from '@canopy/protocol/canopy-core';
import { getProviderPlatformInDaemon } from './daemon-agent-providers-route';

export interface WorkerAgentProviderPlatformDispatcher {
  query(
    name: 'worker.agent.provider.platform.get',
    params: WorkerAgentProviderPlatformGetParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerAgentProviderPlatformGetResult>;
}

export async function isProviderPlatformSupportedThroughWorker(
  dispatcher: WorkerAgentProviderPlatformDispatcher,
  caller: CanopyCallerDescriptor,
  providerId: WorkerAgentProviderId,
): Promise<boolean> {
  const params: WorkerAgentProviderPlatformGetParams = { scope: {} };
  const result = await getProviderPlatformInDaemon(params, () =>
    dispatcher.query('worker.agent.provider.platform.get', params, {
      caller: { ...caller, grants: [WORKER_AGENT_GRANTS.read] },
    }),
  );
  return result.providerIds.includes(providerId);
}
