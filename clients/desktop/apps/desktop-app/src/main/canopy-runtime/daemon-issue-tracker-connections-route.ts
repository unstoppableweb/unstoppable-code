import { randomUUID } from 'node:crypto';
import {
  CoreIntegrationIssueTrackerConnectionConnectParamsSchema,
  CoreIntegrationIssueTrackerConnectionDisconnectParamsSchema,
  CoreIntegrationIssueTrackerConnectionsListParamsSchema,
  type CoreIntegrationIssueTrackerConnectionConnectResult,
  type CoreIntegrationIssueTrackerConnectionDisconnectResult,
  type CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import { withEgressGuard } from './daemon-issue-tracker-read-route';
import {
  runIssueTrackerCredentialOperation,
  runIssueTrackerPeerOperation,
  type LinearDaemonQueryOptions,
} from './daemon-linear-issue-search-route';

const LIST = 'core.integration.issueTracker.connections.list';
const CONNECT = 'core.integration.issueTracker.connection.connect';
const DISCONNECT = 'core.integration.issueTracker.connection.disconnect';

const LIST_DEADLINE_MS = 30_000;
const CONNECT_DEADLINE_MS = 45_000;
const DISCONNECT_DEADLINE_MS = 15_000;

class InvalidConnectionRequestError extends Error {
  constructor() {
    super('Invalid issue tracker connection request.');
    this.name = 'InvalidConnectionRequestError';
  }
}

class IssueTrackerNotOfferedError extends Error {
  constructor() {
    super('This issue tracker isn’t available yet.');
    this.name = 'IssueTrackerNotOfferedError';
  }
}

class ConnectionStorageUnavailableError extends Error {
  constructor() {
    super('Issue tracker connections can’t be saved right now.');
    this.name = 'ConnectionStorageUnavailableError';
  }
}

function once(options: LinearDaemonQueryOptions): {
  readonly signal: AbortSignal;
  readonly metadata: {
    readonly deadlineAt: string;
    readonly idempotencyKey: string;
  };
} {
  return {
    signal: options.signal,
    metadata: { ...options.metadata, idempotencyKey: randomUUID() },
  };
}

export function listIssueTrackerConnectionsOnDaemon(
  request: unknown,
  isOffered: (providerId: string) => boolean,
): Promise<CoreIntegrationIssueTrackerConnectionsListResult> {
  const params =
    CoreIntegrationIssueTrackerConnectionsListParamsSchema.safeParse(request);
  if (!params.success)
    return Promise.reject(new InvalidConnectionRequestError());
  if (!isOffered(params.data.providerId))
    return Promise.resolve({ state: 'absent', connections: [] });
  return runIssueTrackerPeerOperation(
    LIST,
    LIST_DEADLINE_MS,
    (client, options) =>
      client.query(LIST, withEgressGuard(params.data), options),
  );
}

export function connectIssueTrackerSiteOnDaemon(
  request: unknown,
  isOffered: (providerId: string) => boolean,
): Promise<CoreIntegrationIssueTrackerConnectionConnectResult> {
  const params =
    CoreIntegrationIssueTrackerConnectionConnectParamsSchema.safeParse(request);
  if (!params.success)
    return Promise.reject(new InvalidConnectionRequestError());
  if (!isOffered(params.data.providerId))
    return Promise.reject(new IssueTrackerNotOfferedError());
  return runIssueTrackerCredentialOperation(
    CONNECT,
    CONNECT_DEADLINE_MS,
    (client, options) => {
      if (!client.instruction) throw new ConnectionStorageUnavailableError();
      return client.instruction(
        CONNECT,
        withEgressGuard(params.data),
        once(options),
      );
    },
  );
}

export function disconnectIssueTrackerSiteOnDaemon(
  request: unknown,
): Promise<CoreIntegrationIssueTrackerConnectionDisconnectResult> {
  const params =
    CoreIntegrationIssueTrackerConnectionDisconnectParamsSchema.safeParse(
      request,
    );
  if (!params.success)
    return Promise.reject(new InvalidConnectionRequestError());
  return runIssueTrackerCredentialOperation(
    DISCONNECT,
    DISCONNECT_DEADLINE_MS,
    (client, options) => {
      if (!client.instruction) throw new ConnectionStorageUnavailableError();
      return client.instruction(DISCONNECT, params.data, once(options));
    },
  );
}
