import {
  createJiraConnectionsStore,
  createJiraIssueTrackerProvider,
  type JiraConnectionsStore,
  type JiraTransport,
} from '@canopy/core-runtime/node/jira';
import type { IssueTrackerProvider } from '@canopy/core-runtime/node/issue-tracker';
import type {
  GitHubCredentialIdentity,
  VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type { DaemonEgressPolicy } from './egress-policy';
import { daemonLinearEgressGuards } from './integration-linear-issues-search';

declare const __CANOPY_E2E__: boolean | undefined;
declare const __CANOPY_JIRA_API_BASE_URL__: string | undefined;

function testEndpoint(): string | undefined {
  const configured =
    typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
      ? process.env.CANOPY_JIRA_API_BASE_URL?.trim()
      : undefined;
  const bundled =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_JIRA_API_BASE_URL__ === 'string'
      ? __CANOPY_JIRA_API_BASE_URL__
      : undefined;
  return configured || bundled || undefined;
}

export function createDaemonJira(options: {
  readonly dataRoot: string;
  readonly egressPolicy: DaemonEgressPolicy;
  readonly identity: GitHubCredentialIdentity;
  readonly authority: VaultFamilyAuthority;
  readonly accountId: () => Promise<string>;
  readonly send?: typeof fetch;
}): {
  readonly provider: IssueTrackerProvider;
  readonly connections: JiraConnectionsStore;
} {
  const endpoint = testEndpoint();
  const transport: JiraTransport = {
    send: options.send ?? globalThis.fetch,
    ...(endpoint !== undefined && { endpoint }),
    ...daemonLinearEgressGuards(options.dataRoot, options.egressPolicy),
  };
  const isGuardedEgress = options.egressPolicy.profile !== 'default';
  const connections = createJiraConnectionsStore({
    identity: options.identity,
    authority: options.authority,
    transport,
    isGuardedEgress,
  });
  return {
    connections,
    provider: createJiraIssueTrackerProvider({
      resolveConnections: connections.resolve,
      resolveAccountId: options.accountId,
      readCredentialPresence: connections.presence,
      transport,
      isGuardedEgress,
      reportReadFailure: (read, failure) => {
        process.stderr.write(
          `[core-daemon] Failed to read from a Jira site: read=${read} kind=${failure}\n`,
        );
      },
    }),
  };
}
