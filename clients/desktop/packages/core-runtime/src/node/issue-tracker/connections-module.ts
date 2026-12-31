import {
  CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_INSTRUCTIONS,
  CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_QUERY_DEFINITIONS,
  type CoreIntegrationIssueTrackerConnectionConnectParams,
  type CoreIntegrationIssueTrackerConnectionConnectResult,
  type CoreIntegrationIssueTrackerConnectionDisconnectResult,
  type CoreIntegrationIssueTrackerConnectionsListParams,
  type CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { issueTrackerProviderUnknown } from './module';
import type { IssueTrackerRegistry } from './provider';

export interface IssueTrackerConnections {
  readonly providerId: string;
  list(
    input: Omit<CoreIntegrationIssueTrackerConnectionsListParams, 'providerId'>,
    context: Pick<CanopyHandlerContext, 'signal'>,
  ): Promise<CoreIntegrationIssueTrackerConnectionsListResult>;
  connect(
    input: Omit<
      CoreIntegrationIssueTrackerConnectionConnectParams,
      'providerId'
    >,
    context: Pick<CanopyHandlerContext, 'signal'>,
  ): Promise<CoreIntegrationIssueTrackerConnectionConnectResult>;
  disconnect(
    site: string | null,
  ): Promise<CoreIntegrationIssueTrackerConnectionDisconnectResult>;
}

export function createIssueTrackerConnectionsModule(options: {
  readonly registry: IssueTrackerRegistry;
  readonly connections: readonly IssueTrackerConnections[];
}): RuntimeModule {
  const byProvider = new Map<string, IssueTrackerConnections>();
  for (const entry of options.connections) {
    if (!options.registry.get(entry.providerId))
      throw new Error(
        `Issue tracker connections name an unregistered provider: ${entry.providerId}`,
      );
    if (byProvider.has(entry.providerId))
      throw new Error(
        `Issue tracker connections are registered twice for provider: ${entry.providerId}`,
      );
    byProvider.set(entry.providerId, entry);
  }
  const connectionsOf = (providerId: string): IssueTrackerConnections => {
    const entry = byProvider.get(providerId);
    if (entry) return entry;
    if (!options.registry.get(providerId)) throw issueTrackerProviderUnknown();
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This issue tracker has no site connections on this core.',
      retry: { kind: 'never' },
    });
  };
  return defineRuntimeModule({
    name: 'core.integration.issueTracker.connections',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_QUERY_DEFINITIONS,
      instructions: CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.integration.issueTracker.connections.list': (
          { providerId, ...input },
          context,
        ) => connectionsOf(providerId).list(input, context),
      },
      instructions: {
        'core.integration.issueTracker.connection.connect': (
          { providerId, ...input },
          context,
        ) => connectionsOf(providerId).connect(input, context),
        'core.integration.issueTracker.connection.disconnect': ({
          providerId,
          site,
        }) => connectionsOf(providerId).disconnect(site),
      },
      streams: {},
    },
  });
}
