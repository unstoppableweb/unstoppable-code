import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import {
  CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS,
  type CoreRuntimeStopResult,
} from '@canopy/protocol/canopy-core';

export const RUNTIME_STOP_REASON = 'requested by the owning app';

export interface DaemonRuntimeStop {
  readonly module: RuntimeModule;
  bind(requestStop: (reason: string) => void): void;
}

export function createDaemonRuntimeStop(): DaemonRuntimeStop {
  let requestStop: ((reason: string) => void) | undefined;
  return {
    bind(next): void {
      requestStop = next;
    },
    module: defineRuntimeModule({
      name: 'core.runtime.stop',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: CORE_RUNTIME_STOP_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.runtime.stop': (): CoreRuntimeStopResult => {
            setImmediate(() => requestStop?.(RUNTIME_STOP_REASON));
            return { stopping: true };
          },
        },
        streams: {},
      },
    }),
  };
}
