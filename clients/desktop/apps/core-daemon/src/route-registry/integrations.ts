import {
  CORE_INTEGRATION_MCP_OAUTH_PREFIX,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX,
  CORE_PROVIDER_AUTH_OPERATIONS,
} from '@canopy/protocol/canopy-core';
import { CORE_PULL_REQUEST_POLLER_OPERATIONS } from '../github-pr-poller';
import { CORE_PULL_REQUEST_COMMIT_MESSAGES_OPERATIONS } from '@canopy/core-runtime/node/github/commit-messages-generate';
import { CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS } from '../github-refresh-ledger';
import type { DaemonRouteRegistryDomain } from './types';

export const INTEGRATIONS_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...CORE_PROVIDER_AUTH_OPERATIONS,
    // CAN-9905: outbound Linear token probe and issue search require an active lease.
    'core.integration.credential.validate',
    'core.integration.linear.issues.search',
    // CAN-10582: the saved Linear token check sends that token outbound too.
    'core.integration.linear.credential.check',
    'core.integration.linear.credential.save',
    // CAN-10597: the gateway key save probes the gateway with the key.
    'core.integration.modelGatewayCredential.save',
    ...CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS,
    ...CORE_PULL_REQUEST_POLLER_OPERATIONS,
    ...CORE_PULL_REQUEST_COMMIT_MESSAGES_OPERATIONS,
    // CAN-9912: org folder inspection reads local paths and refreshes the catalog.
    'core.orgProject.folder.inspect',
    // CAN-8939: the review read, which may lazily fetch under it.
    'core.review.get',
    // CAN-9907 L0: Linear previews and GitHub listing send a stored token out.
    'core.integration.resource.get',
    'core.integration.resource.list',
    // CAN-9910: runs:unshare deletes the hosted run under the cloud credential.
    'core.publication.run.unshare',
  ],
  leaseBoundPrefixes: [
    // CAN-10597: the gateway key custody, the raw-key lease included.
    CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_PREFIX,
    // CAN-10813: MCP OAuth sign-in, served by S2-3 under the caller's lease.
    CORE_INTEGRATION_MCP_OAUTH_PREFIX,
    // CAN-9911: org shared connections act under the cloud credential.
    'core.integration.sharedConnection.',
    // CAN-9912 L6 A1: the org project catalog acts under the cloud credential.
    'core.orgProject.catalog.',
    // CAN-9910: the Slack interest block list, its one writer.
    'core.slack.interestBlockList.',
    // CAN-9910: Slack interest terms & profile sync, served by core-daemon.
    'core.slack.interestTerms.',
    // CAN-10302: the org project links write the dismissals and select a context.
    'core.orgProject.links.',
    // CAN-10301: shared-run comment writes act under it too.
    'core.publication.comment.',
  ],
  sameKeyFencedOperations: [
    // CAN-10597: a gateway key save fenced by a lease end may have reached
    // its put; the fence's `same_idempotency_key` retry joins or replays the
    // daemon's answer (outcome-unknown included) instead of reading it as
    // a plain cancel.
    'core.integration.modelGatewayCredential.save',
  ],
};
