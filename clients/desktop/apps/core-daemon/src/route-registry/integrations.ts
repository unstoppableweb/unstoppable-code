import { CORE_PROVIDER_AUTH_OPERATIONS } from '@canopy/protocol/canopy-core';
import { CORE_PULL_REQUEST_POLLER_OPERATIONS } from '../github-pr-poller';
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
    ...CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS,
    ...CORE_PULL_REQUEST_POLLER_OPERATIONS,
    // CAN-9912: org folder inspection reads local paths and refreshes the catalog.
    'core.orgProject.folder.inspect',
    // CAN-8939: the review read, which may lazily fetch under it.
    'core.review.get',
    // CAN-9910: runs:unshare deletes the hosted run under the cloud credential.
    'core.publication.run.unshare',
  ],
  leaseBoundPrefixes: [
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
};
