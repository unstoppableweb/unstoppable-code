import { randomUUID } from 'node:crypto';
import {
  CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  type CoreProviderAuthEventsItem,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  createProviderAuthStateMachine,
  type ProviderAuthStateMachine,
} from './state';

// ---------------------------------------------------------------------------
// `core.providerAuth.*` (CAN-9909 A3): the core daemon is the one writer of the
// native Claude and Codex auth state. Electron main sends what its probes saw,
// reads the revision back, and follows `core.providerAuth.events`; it acts on
// its own sessions in reaction. The daemon never calls main.
// ---------------------------------------------------------------------------

export interface CoreProviderAuthModuleOptions {
  /** Names this daemon run; defaults to a random id. */
  readonly epoch?: string;
  readonly now?: () => number;
  /**
   * The state machine to serve, so the daemon's own turn-start facts read
   * the same snapshot (CAN-9909 G0-1); `epoch` and `now` then don't apply.
   */
  readonly machine?: ProviderAuthStateMachine;
}

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message.slice(0, 4_096)
      : "Provider sign-in state couldn't be updated.";
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.providerAuth.failed',
      message,
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createCoreProviderAuthModule(
  options: CoreProviderAuthModuleOptions = {},
): RuntimeModule {
  const machine =
    options.machine ??
    createProviderAuthStateMachine({
      epoch: options.epoch ?? randomUUID(),
      ...(options.now && { now: options.now }),
    });
  const listeners = new Set<(item: CoreProviderAuthEventsItem) => void>();

  return defineRuntimeModule({
    name: 'core.providerAuth',
    plane: 'core',
    services: [
      {
        name: 'core.providerAuth',
        plane: 'core',
        stop: {
          4: (): Promise<void> => {
            listeners.clear();
            return Promise.resolve();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
      instructions: CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
      streams: CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.providerAuth.state.get': () =>
          Promise.resolve(machine.snapshot()),
      },
      instructions: {
        'core.providerAuth.observe': (params) => {
          try {
            const result = machine.observe(params);
            if (result.transition.outcome === 'superseded')
              return Promise.resolve(result);
            const item: CoreProviderAuthEventsItem = {
              snapshot: result.snapshot,
              transition: result.transition,
            };
            for (const listener of Array.from(listeners)) {
              try {
                listener(item);
              } catch {
                // A failing subscriber must never block its siblings.
              }
            }
            return Promise.resolve(result);
          } catch (error) {
            return Promise.reject(toOperationError(error));
          }
        },
      },
      streams: {
        'core.providerAuth.events': (
          _params,
          _context,
          sink,
        ): Promise<(() => void) | void> => {
          const listener = (item: CoreProviderAuthEventsItem): void => {
            if (sink.emit(item) === null) listeners.delete(listener);
          };
          listeners.add(listener);
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });
}
