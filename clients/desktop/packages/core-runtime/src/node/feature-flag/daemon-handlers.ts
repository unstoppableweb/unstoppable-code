import {
  type CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS,
  type CORE_FEATURE_FLAG_QUERY_DEFINITIONS,
  type CORE_FEATURE_FLAG_STREAM_DEFINITIONS,
  FEATURE_FLAG_ERROR_CODES,
  FEATURE_FLAG_GRANTS,
  type CanopyCallerDescriptor,
  type FeatureFlagDesktopState,
  type FeatureFlagEvent,
} from '@canopy/protocol/canopy-core';

import { createCoreFeatureFlagHandlers } from '../../feature-flag/handlers';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../runtime/types';
import {
  FeatureFlagTargetingStaleError,
  type FeatureFlagEvaluator,
} from './service';

export interface DaemonFeatureFlagHandlers {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_FEATURE_FLAG_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_FEATURE_FLAG_INSTRUCTION_DEFINITIONS
  >;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_FEATURE_FLAG_STREAM_DEFINITIONS
  >;
}

const EVALUATOR_ERROR = 'The feature flag evaluator reported an error.';

function holdsDesktopGrant(caller: CanopyCallerDescriptor): boolean {
  return caller.grants.includes(FEATURE_FLAG_GRANTS.desktop);
}

function desktopScopeRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    code: FEATURE_FLAG_ERROR_CODES.DESKTOP_SCOPE_REFUSED,
    message:
      'The desktop feature flag scope is only for the launching desktop.',
    details: { reason: 'DESKTOP_SCOPE_REFUSED' },
    retry: { kind: 'never' },
  });
}

function evaluatorClosed(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: FEATURE_FLAG_ERROR_CODES.EVALUATOR_CLOSED,
    message: 'The feature flag evaluator is shutting down.',
    retry: { kind: 'never' },
  });
}

export function createDaemonFeatureFlagHandlers(
  evaluator: FeatureFlagEvaluator,
  onDesktopPresence?: (attached: boolean) => void,
): DaemonFeatureFlagHandlers {
  const core = createCoreFeatureFlagHandlers({
    snapshot: () => evaluator.getSnapshot(),
    subscribe: (listener) => evaluator.onSnapshotChanged(() => listener()),
    contextGeneration: () => evaluator.getContextGeneration(),
  });
  const desktopEpoch = crypto.randomUUID();
  let desktopSequence = 0;
  const desktopListeners = new Set<(state: FeatureFlagDesktopState) => void>();
  const detach = (listener: (state: FeatureFlagDesktopState) => void): void => {
    if (desktopListeners.delete(listener) && desktopListeners.size === 0)
      onDesktopPresence?.(false);
  };
  evaluator.onDesktopStateChanged(() => {
    desktopSequence += 1;
    const state = evaluator.getDesktopState();
    for (const listener of [...desktopListeners]) listener(state);
  });

  const desktopEvent = (state: FeatureFlagDesktopState): FeatureFlagEvent => ({
    revision: desktopSequence,
    changed: {},
    provenance: {
      status: state.status,
      initialized: state.initialized,
      error: state.error === null ? null : EVALUATOR_ERROR,
    },
    evaluatedAt: state.updatedAt,
    desktop: state,
  });

  return {
    queries: {
      'core.featureFlag.snapshot.get': async (params, context) => {
        if (params.scope !== 'desktop')
          return core.queries['core.featureFlag.snapshot.get'](params, context);
        if (!holdsDesktopGrant(context.caller)) throw desktopScopeRefused();
        const coreView = await core.queries['core.featureFlag.snapshot.get'](
          params.keys === undefined ? {} : { keys: params.keys },
          context,
        );
        return { ...coreView, desktop: evaluator.getDesktopState() };
      },
    },
    instructions: {
      'core.featureFlag.targeting.publish': (params) => {
        if (evaluator.isDisposed()) throw evaluatorClosed();
        try {
          return { version: evaluator.publishTargeting(params) };
        } catch (error) {
          if (!(error instanceof FeatureFlagTargetingStaleError)) throw error;
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: FEATURE_FLAG_ERROR_CODES.TARGETING_STALE,
            message: error.message,
            retry: { kind: 'never' },
          });
        }
      },
      'core.featureFlag.context.refresh': async (params) => {
        if (evaluator.isDisposed()) throw evaluatorClosed();
        if (params.mode === 'invalidate') evaluator.invalidateContext();
        else await evaluator.refreshContext();
        return evaluator.getDesktopState();
      },
      'core.featureFlag.retry.request': (params) => {
        if (evaluator.isDisposed()) throw evaluatorClosed();
        evaluator.requestRetry(params.trigger);
        return {};
      },
    },
    streams: {
      'core.featureFlag.events': (params, context, sink) => {
        if (params.scope !== 'desktop')
          return core.streams['core.featureFlag.events'](params, context, sink);
        if (!holdsDesktopGrant(context.caller))
          return Promise.reject(desktopScopeRefused());
        if (params.cursor)
          return Promise.reject(
            new CanopyOperationError({
              kind: 'invalid_argument',
              message: 'The desktop feature flag scope opens without a cursor.',
              retry: { kind: 'never' },
            }),
          );
        let open = true;
        const emit = (state: FeatureFlagDesktopState): void => {
          if (!open) return;
          if (
            sink.emitAt(
              { daemonEpoch: desktopEpoch, sequence: desktopSequence },
              desktopEvent(state),
            ) === null
          ) {
            open = false;
            detach(emit);
          }
        };
        desktopListeners.add(emit);
        if (desktopListeners.size === 1) onDesktopPresence?.(true);
        emit(evaluator.getDesktopState());
        if (!open) return Promise.resolve();
        return Promise.resolve(() => {
          open = false;
          detach(emit);
        });
      },
    },
  };
}
