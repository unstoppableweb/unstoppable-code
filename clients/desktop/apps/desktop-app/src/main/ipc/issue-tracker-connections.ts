import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  CoreIntegrationIssueTrackerConnectionConnectResult,
  CoreIntegrationIssueTrackerConnectionDisconnectResult,
  CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import {
  connectIssueTrackerSiteOnDaemon,
  disconnectIssueTrackerSiteOnDaemon,
  listIssueTrackerConnectionsOnDaemon,
} from '../canopy-runtime/daemon-issue-tracker-connections-route';
import { isIssueTrackerOffered } from '../canopy-runtime/issue-tracker-rollout';
import { registerIpcHandler } from './register';

export function registerIssueTrackerConnectionHandlers(): void {
  registerIpcHandler<
    [unknown],
    CoreIntegrationIssueTrackerConnectionsListResult
  >(IPC_CHANNELS.issueTrackerListConnections, (_event, request) =>
    listIssueTrackerConnectionsOnDaemon(request, isIssueTrackerOffered),
  );

  registerIpcHandler<
    [unknown],
    CoreIntegrationIssueTrackerConnectionConnectResult
  >(IPC_CHANNELS.issueTrackerConnectSite, (_event, request) =>
    connectIssueTrackerSiteOnDaemon(request, isIssueTrackerOffered),
  );

  registerIpcHandler<
    [unknown],
    CoreIntegrationIssueTrackerConnectionDisconnectResult
  >(IPC_CHANNELS.issueTrackerDisconnectSite, (_event, request) =>
    disconnectIssueTrackerSiteOnDaemon(request),
  );
}
