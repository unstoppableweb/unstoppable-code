import { codexSpeedRouteProfileFromObservation } from '@canopy/core-runtime/node/agent/providers/codex';
import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CODEX_SPEED_MAX_CONSUMERS,
  CORE_CODEX_SPEED_INSTRUCTIONS,
  CORE_CODEX_SPEED_QUERIES,
  type CanopyCallerDescriptor,
  type CodexSpeedRead,
  type CodexSpeedReadPlan,
} from '@canopy/protocol/canopy-core';

function assertPeer(caller: CanopyCallerDescriptor): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Speed discovery requires the launching desktop.',
      retry: { kind: 'never' },
    });
}

// A forced read bypasses freshness and failure backoff, but still joins an
// outstanding fetch. A failed refresh can leave an unexpired list usable.
function planRead(
  clock: CodexSpeedRead['native'],
  force: boolean,
  now: number,
): CodexSpeedReadPlan['native'] {
  if (clock.pending) return 'join';
  if (force) return 'refresh';
  if (clock.expiresAt !== null && now <= clock.expiresAt) return 'reuse';
  if (clock.retryAt !== null && now < clock.retryAt) return 'reuse';
  return 'refresh';
}

export function createDaemonCodexSpeed(
  now: () => number = Date.now,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.agent.codexSpeed',
    plane: 'core',
    definitions: {
      queries: CORE_CODEX_SPEED_QUERIES,
      instructions: CORE_CODEX_SPEED_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.agent.codexSpeed.read': (params, { caller }) => {
          assertPeer(caller);
          const at = now();
          return {
            native: planRead(params.native, params.force, at),
            ...(params.proxy && {
              proxy: planRead(params.proxy, params.force, at),
            }),
          };
        },
        'core.agent.codexSpeed.readRoute': (params, { caller }) => {
          assertPeer(caller);
          // The daemon launch intent does not carry the account admission proof.
          return {
            routeProfile: codexSpeedRouteProfileFromObservation(params),
            ...(params.daemonChat && { persistentUnavailable: true as const }),
          };
        },
      },
      instructions: {
        'core.agent.codexSpeed.setActive': (
          { previous, consumerId, active },
          { caller },
        ) => {
          assertPeer(caller);
          const consumers = new Set(previous);
          if (active) consumers.add(consumerId);
          else consumers.delete(consumerId);
          if (consumers.size > CODEX_SPEED_MAX_CONSUMERS)
            throw new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'Invalid Codex speed capability request.',
              retry: { kind: 'never' },
            });
          return { consumers: [...consumers], refresh: consumers.size > 0 };
        },
      },
      streams: {},
    },
  });
}
