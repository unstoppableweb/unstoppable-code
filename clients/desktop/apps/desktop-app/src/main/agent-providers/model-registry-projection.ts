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

/** The dispatcher surface the model-registry projection uses. */
export interface WorkerAgentProviderDispatcher {
  query(
    name: 'worker.agent.provider.list',
    params: WorkerAgentProviderListParams,
    options: CanopyQueryOptions,
  ): Promise<WorkerAgentProviderListResult>;
}

/** The snapshot without one provider's model catalog. */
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

/**
 * The host's snapshot under the list that answered: a provider the host
 * listed but the answering list (core-daemon's registry, CAN-9909) withheld
 * loses its catalog. An in-process answer withholds nothing.
 */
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

/**
 * `model-registry:get` (async) as a projection of `worker.agent.provider.list`
 * (CAN-4121 D13): dispatches the local scope with a per-call
 * `worker.agent.read` grant, and returns the registry snapshot the host built
 * inside the projection under the answering list's providers.
 */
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
