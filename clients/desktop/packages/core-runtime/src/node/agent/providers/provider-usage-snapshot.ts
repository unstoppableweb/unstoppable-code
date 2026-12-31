import {
  WORKER_AGENT_PROVIDER_USAGE_CODES,
  WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS,
  type WorkerAgentProviderUsageLoadResult,
  type WorkerAgentProviderUsageSnapshotPublishResult,
  type WorkerAgentProviderUsageSnapshotState,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { ProviderUsageRefresh } from './provider-usage-refresh';
import { CanopyOperationError } from '../../../runtime/errors';

/**
 * Most desktop app runs whose snapshots one daemon keeps. Only the launching
 * desktop's proven peer publishes, so more than one is a handover; the
 * least recently used publisher is forgotten first.
 */
export const PROVIDER_USAGE_MAX_PUBLISHERS = 4;

interface HeldSnapshot {
  readonly refresh: ProviderUsageRefresh;
  readonly revision: number;
  readonly state: WorkerAgentProviderUsageSnapshotState;
  /** The state as published, to accept an identical republish. */
  readonly fingerprint: string;
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: WORKER_AGENT_PROVIDER_USAGE_CODES.unavailable,
    message,
    retry: { kind: 'never' },
  });
}

/**
 * The daemon's provider usage snapshot owner (CAN-9909): the newest revision
 * each desktop run published, answered only to a load from that same run at
 * or above the revision it names. The same publisher owns a bounded set of
 * credential-free refreshes. The snapshot lives in memory only, so a restarted
 * daemon answers unavailable until main publishes again.
 */
export function createWorkerAgentProviderUsageModule(): RuntimeModule {
  const held = new Map<string, HeldSnapshot>();

  const publish = (params: {
    readonly publisherId: string;
    readonly revision: number;
    readonly state: WorkerAgentProviderUsageSnapshotState;
  }): WorkerAgentProviderUsageSnapshotPublishResult => {
    const fingerprint = JSON.stringify(params.state);
    const current = held.get(params.publisherId);
    if (current) {
      if (
        params.revision < current.revision ||
        (params.revision === current.revision &&
          fingerprint !== current.fingerprint)
      )
        throw new CanopyOperationError({
          kind: 'conflict',
          code: WORKER_AGENT_PROVIDER_USAGE_CODES.revisionConflict,
          message:
            'A newer provider usage snapshot is already held for this publisher.',
          retry: { kind: 'never' },
        });
      // Re-inserted below, so this publisher becomes the most recent.
      held.delete(params.publisherId);
    }
    const refresh = current?.refresh ?? new ProviderUsageRefresh();
    if (params.state.kind === 'absent') refresh.invalidate();
    held.set(params.publisherId, {
      refresh,
      revision: params.revision,
      state: params.state,
      fingerprint,
    });
    while (held.size > PROVIDER_USAGE_MAX_PUBLISHERS) {
      const oldest = held.keys().next().value;
      if (oldest === undefined) break;
      held.get(oldest)?.refresh.invalidate();
      held.delete(oldest);
    }
    return { publisherId: params.publisherId, revision: params.revision };
  };

  const load = (params: {
    readonly publisherId: string;
    readonly minRevision: number;
  }): WorkerAgentProviderUsageLoadResult => {
    const current = held.get(params.publisherId);
    if (!current)
      throw unavailable('No provider usage snapshot has been published.');
    if (current.state.kind === 'absent')
      throw unavailable('Provider usage is unavailable right now.');
    if (current.revision < params.minRevision)
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: WORKER_AGENT_PROVIDER_USAGE_CODES.stale,
        message: 'The provider usage snapshot is older than the latest one.',
        retry: { kind: 'never' },
      });
    held.delete(params.publisherId);
    held.set(params.publisherId, current);
    return { revision: current.revision, projection: current.state.projection };
  };

  return defineRuntimeModule({
    name: 'worker.agent.providerUsage',
    plane: 'worker',
    services: [
      {
        name: 'worker.agent.providerUsage',
        plane: 'worker',
        stop: {
          3: () => {
            for (const snapshot of held.values()) snapshot.refresh.invalidate();
            held.clear();
          },
        },
      },
    ],
    definitions: {
      queries: WORKER_AGENT_PROVIDER_USAGE_QUERY_DEFINITIONS,
      instructions: WORKER_AGENT_PROVIDER_USAGE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'worker.agent.providerUsage.load': (params) =>
          Promise.resolve(load(params)),
      },
      instructions: {
        'worker.agent.providerUsage.refresh': async (params) => {
          const snapshot = load({
            publisherId: params.publisherId,
            minRevision: params.revision,
          });
          const owner = held.get(params.publisherId);
          const result = await owner?.refresh.advance(params, snapshot);
          if (
            !result ||
            (result.kind === 'done' &&
              held.get(params.publisherId)?.revision !== result.revision)
          )
            throw unavailable(
              'The provider usage refresh is no longer current.',
            );
          return result;
        },
        'worker.agent.providerUsage.snapshot.publish': (params) =>
          Promise.resolve(publish(params)),
      },
      streams: {},
    },
  });
}
