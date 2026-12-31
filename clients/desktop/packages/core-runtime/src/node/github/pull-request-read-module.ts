import {
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_QUEUE_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  createCorePullRequestHandlers,
  createCorePullRequestInstructionHandlers,
  type CorePullRequestHost,
} from './core-pull-request';

export function createCorePullRequestModule(
  host: CorePullRequestHost,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest',
    plane: 'core',
    services: [],
    definitions: {
      queries: {
        ...CORE_PULL_REQUEST_QUERY_DEFINITIONS,
        ...CORE_PULL_REQUEST_MERGE_QUEUE_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
        ...CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
        ...CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
        ...CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
      },
      streams: {},
    },
    handlers: {
      queries: createCorePullRequestHandlers(host),
      instructions: createCorePullRequestInstructionHandlers(host),
      streams: {},
    },
  });
}
