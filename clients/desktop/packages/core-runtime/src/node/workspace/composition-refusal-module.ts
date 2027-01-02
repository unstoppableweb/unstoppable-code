import { CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CORE_COMPOSITION_REFUSAL_OPERATIONS,
  createCoreCompositionRefusalHandlers,
} from './source-composition-commands';

export const CORE_COMPOSITION_REFUSAL_DAEMON_OPERATIONS: readonly string[] =
  CORE_COMPOSITION_REFUSAL_OPERATIONS;

const COMBINE = 'core.workspace.composition.combine';
const RETRY = 'core.workspace.composition.retry';
const SPLIT = 'core.workspace.composition.split';

export function createCoreCompositionRefusalModule(): RuntimeModule {
  const handlers = createCoreCompositionRefusalHandlers();
  return defineRuntimeModule({
    name: 'core.workspace.composition',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        [COMBINE]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[COMBINE],
        [RETRY]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[RETRY],
        [SPLIT]: CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[SPLIT],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [COMBINE]: handlers[COMBINE],
        [RETRY]: handlers[RETRY],
        [SPLIT]: handlers[SPLIT],
      },
      streams: {},
    },
  });
}
