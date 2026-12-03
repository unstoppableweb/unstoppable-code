import {
  CORE_PULL_REQUEST_MERGE_QUEUE_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  createCorePullRequestHandlers,
  type CorePullRequestHost,
} from './core-pull-request';

/**
 * `core.pullRequest.get`, `.list` and `.mergeQueue.get` for a host that
 * reads GitHub itself (CAN-4109): the daemon composes it over its own
 * request handle. Writes stay with the desktop dispatcher.
 */
export function createCorePullRequestReadModule(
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
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: createCorePullRequestHandlers(host),
      instructions: {},
      streams: {},
    },
  });
}
