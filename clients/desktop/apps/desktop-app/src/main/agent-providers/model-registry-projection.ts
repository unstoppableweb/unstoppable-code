import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type CanopyQueryOptions } from '@canopy/core-runtime';
import {
  WORKER_AGENT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerAgentProviderId,
  type WorkerAgentProviderListParams,
  type WorkerAgentProviderListResult,
} from '@canopy/protocol/canopy-core';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared/types';
import { runWithModelRegistryCapture } from './desktop-provider-host';

export interface WorkerAgentProviderDispatcher {
  query(
    name: 'worker.agent.provider.list',
    params: WorkerAgentProviderListParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerAgentProviderListResult>;
}

function withoutCatalog(
  snapshot: ModelRegistrySnapshot,
  providerId: WorkerAgentProviderId,
): ModelRegistrySnapshot {
  switch (providerId) {
    case 'claude':
      return { ...snapshot, claude: [] };
    case 'codex':
      return { ...snapshot, codex: [] };
    case 'ollama':
      return { ...snapshot, ollama: [] };
    case 'antigravity':
      return { ...snapshot, antigravity: [] };
    case 'cursor':
      return { ...snapshot, cursor: [] };
    case 'copilot':
      return { ...snapshot, copilot: [] };
    case 'opencode':
      return { ...snapshot, opencode: [] };
  }
}

export function applyProviderList(
  snapshot: ModelRegistrySnapshot,
  listed: readonly WorkerAgentProviderId[] | undefined,
  list: WorkerAgentProviderListResult,
): ModelRegistrySnapshot {
  const answered = new Set(list.providers.map((entry) => entry.providerId));
  let projected = snapshot;
  for (const providerId of listed ?? [])
    if (!answered.has(providerId))
      projected = withoutCatalog(projected, providerId);
  return projected;
}

export async function getModelRegistryThroughWorker(
  dispatcher: WorkerAgentProviderDispatcher,
  caller: CanopyCallerDescriptor,
  probe = false,
  recheck = false,
  afterProbe?: () => Promise<void>,
  onLateGoogleRejection?: (snapshot: ModelRegistrySnapshot) => void,
): Promise<ModelRegistrySnapshot> {
  let snapshot: ModelRegistrySnapshot | undefined;
  let listed: readonly WorkerAgentProviderId[] | undefined;
  let list: WorkerAgentProviderListResult;
  try {
    ({
      value: list,
      snapshot,
      listed,
    } = await runWithModelRegistryCapture(
      () =>
        dispatcher.query(
          'worker.agent.provider.list',
          { scope: {}, probe },
          { caller: { ...caller, grants: [WORKER_AGENT_GRANTS.read] } },
        ),
      recheck,
      afterProbe,
      onLateGoogleRejection,
    ));
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.runtimeCause instanceof Error
    )
      throw error.runtimeCause;
    throw error;
  }
  if (snapshot === undefined)
    throw new Error('Model registry projection was not captured.');
  return applyProviderList(snapshot, listed, list);
}
