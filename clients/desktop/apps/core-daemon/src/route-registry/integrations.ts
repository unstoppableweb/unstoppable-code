import {
  CORE_INTEGRATION_MCP_OAUTH_PREFIX,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX,
  CORE_PROVIDER_AUTH_OPERATIONS,
  CORE_PROVIDER_SIGN_IN_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_PULL_REQUEST_POLLER_OPERATIONS } from '../github-pr-poller';
import { CORE_PULL_REQUEST_COMMIT_MESSAGES_OPERATIONS } from '@canopy/core-runtime/node/github/commit-messages-generate';
import { CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS } from '../github-refresh-ledger';
import type { DaemonRouteRegistryDomain } from './types';

export const INTEGRATIONS_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_PROVIDER_AUTH_OPERATIONS,
    ...CORE_PROVIDER_SIGN_IN_OPERATIONS,
    'core.integration.credential.validate',
    'core.integration.linear.credential.save',
    'core.integration.issueTracker.issues.search',
    'core.integration.issueTracker.inEffect.get',
    'core.integration.issueTracker.issue.read',
    'core.integration.issueTracker.keyPrefixes.list',
    'core.integration.issueTracker.credential.check',
    'core.integration.issueTracker.credential.save',
    'core.integration.issueTracker.connections.list',
    'core.integration.issueTracker.connection.connect',
    'core.integration.issueTracker.connection.disconnect',
    'core.integration.modelGatewayCredential.save',
    ...CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS,
    ...CORE_PULL_REQUEST_POLLER_OPERATIONS,
    ...CORE_PULL_REQUEST_COMMIT_MESSAGES_OPERATIONS,
    'core.orgProject.folder.inspect',
    'core.review.get',
    'core.integration.resource.get',
    'core.integration.resource.list',
    'core.publication.run.share',
    'core.publication.run.unshare',
  ],
  leaseBoundPrefixes: [
    CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX,
    CORE_INTEGRATION_MCP_OAUTH_PREFIX,
    'core.integration.sharedConnection.',
    'core.orgProject.catalog.',
    'core.slack.interestBlockList.',
    'core.slack.interestTerms.',
    'core.orgProject.links.',
    'core.publication.comment.',
  ],
  sameKeyFencedOperations: ['core.integration.modelGatewayCredential.save'],
};
