import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_AGENT_USAGE_LIMITS_CODES,
  WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
  type WorkerAgentUsageLimitsSnapshotPublishResult,
  type WorkerAgentUsageLimitsSnapshotState,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import { createWorkerAgentUsageLimitsHandlers } from './worker-agent-usage-limits';

/**
 * Most desktop app runs whose passive usage-limits snapshots one daemon keeps.
 * Only the launching desktop's proven peer publishes, so more than one is a
 * handover; the least recently used publisher is forgotten first.
 */
export const USAGE_LIMITS_MAX_PUBLISHERS = 4;

interface HeldUsageLimitsSnapshot {
  readonly revision: number;
  readonly state: WorkerAgentUsageLimitsSnapshotState;
  /** The state as published, to accept an identical republish. */
  readonly fingerprint: string;
}

export interface WorkerAgentUsageLimitsModuleOptions {
  readonly authorityId: string;
  readonly targetId?: string;
  /** Same passive observation as usageLimits.get. No new cache or refresh. */
  readonly attachSnapshot?: (
    read: () =>
      | Extract<
          WorkerAgentUsageLimitsSnapshotState,
          { kind: 'present' }
        >['snapshot']
      | null,
  ) => void;
}

/**
 * The daemon's passive usage-limits snapshot owner (CAN-9909): holds the
 * newest sanitized `UsageLimitsSnapshot` Electron main's proven peer
 * published, and answers `worker.agent.usageLimits.get` through
 * {@link createWorkerAgentUsageLimitsHandlers}. Read-only host facts
 * (CR 805): nothing here reads a provider, a credential, or the account
 * proxy, and nothing calls back into the publisher. The snapshot lives in
 * memory only, so a restarted daemon answers `unavailable` until main
 * publishes again.
 */
export function createWorkerAgentUsageLimitsModule(
  options: WorkerAgentUsageLimitsModuleOptions,
): RuntimeModule {
  const held = new Map<string, HeldUsageLimitsSnapshot>();
  let activePublisherId: string | undefined;

  const publish = (params: {
    readonly publisherId: string;
    readonly revision: number;
    readonly state: WorkerAgentUsageLimitsSnapshotState;
  }): WorkerAgentUsageLimitsSnapshotPublishResult => {
    const fingerprint = JSON.stringify(params.state);
    const current = held.get(params.publisherId);
    if (current) {
      if (
        params.revision < current.revision ||
        (params.revision === current.revision &&
          fingerprint !== current.fingerprint)
      ) {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: WORKER_AGENT_USAGE_LIMITS_CODES.revisionConflict,
          message:
            'A newer usage limits snapshot is already held for this publisher.',
          retry: { kind: 'never' },
        });
      }
      // Identical replay: accepted without letting a stale publisher hijack
      // a newer active publisher's slot.
      if (params.revision === current.revision) {
        return { publisherId: params.publisherId, revision: params.revision };
      }
      // Re-inserted below, so this publisher becomes the most recent.
      held.delete(params.publisherId);
    }
    held.set(params.publisherId, {
      revision: params.revision,
      state: params.state,
      fingerprint,
    });
    activePublisherId = params.publisherId;
    while (held.size > USAGE_LIMITS_MAX_PUBLISHERS) {
      const oldest = held.keys().next().value;
      if (oldest === undefined) break;
      held.delete(oldest);
      if (activePublisherId === oldest) activePublisherId = undefined;
    }
    return { publisherId: params.publisherId, revision: params.revision };
  };

  const get = ():
    | Extract<
        WorkerAgentUsageLimitsSnapshotState,
        { kind: 'present' }
      >['snapshot']
    | null => {
    if (activePublisherId === undefined) return null;
    const current = held.get(activePublisherId);
    if (!current || current.state.kind !== 'present') return null;
    return current.state.snapshot;
  };
  options.attachSnapshot?.(get);
  const queryHandlers = createWorkerAgentUsageLimitsHandlers({
    authorityId: options.authorityId,
    targetId: options.targetId ?? CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    get,
  });

  return defineRuntimeModule({
    name: 'worker.agent.usageLimits',
    plane: 'worker',
    definitions: {
      queries: WORKER_AGENT_USAGE_LIMITS_QUERY_DEFINITIONS,
      instructions: WORKER_AGENT_USAGE_LIMITS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: queryHandlers.queries,
      instructions: {
        'worker.agent.usageLimits.snapshot.publish': (params) =>
          Promise.resolve(publish(params)),
      },
      streams: {},
    },
  });
}
