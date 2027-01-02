import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createOrganizationIssueTrackers,
  NO_ORGANIZATION_ISSUE_TRACKER,
  type OrganizationIssueTrackers,
} from '@canopy/core-runtime/node/issue-tracker';
import {
  hasCloudAccountCredential,
  type DaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import { CanopyTransportError } from '@canopy/core-transport';
import { CatalogProjectSetupGetResultSchema } from '@canopy/protocol/canopy-core';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
} from './catalog-mcp-curated';
import type { DaemonIntegrationSharedConnectionsOptions } from './integration-shared-connections';

const PROJECT_SETUP_READ = 'core.catalog.projectSetup.get';
const IssueTrackerSetupSchema = CatalogProjectSetupGetResultSchema.pick({
  issueTracker: true,
});
const READ_TIMEOUT_MS = 4_000;
const UNREADABLE_SESSION = 'The cloud session could not be read.';

function logStaleChoice(error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      component: 'organization-issue-tracker',
      message: 'Kept the last known organization issue tracker.',
      ...(error instanceof Error ? { error: error.message } : {}),
    })}\n`,
  );
}

function isKind(error: unknown, kinds: readonly string[]): boolean {
  return (
    error instanceof CanopyOperationError && kinds.includes(error.payload.kind)
  );
}

function isServerRefusal(error: unknown): boolean {
  return (
    isKind(error, ['not_found', 'permission_denied']) &&
    !(
      error instanceof CanopyOperationError &&
      error.runtimeCause instanceof CanopyTransportError
    )
  );
}

export async function signedInAccountId(
  authority: Pick<DaemonCloudAccountServices['authority'], 'read'>,
): Promise<string | null> {
  const read = await authority.read();
  if (read.kind === 'inactive') return null;
  if (read.kind !== 'ok') throw new Error(UNREADABLE_SESSION);
  if (
    !hasCloudAccountCredential(read.record) ||
    read.record.authMode === 'guest'
  )
    return null;
  if (!read.record.accountId) throw new Error(UNREADABLE_SESSION);
  return read.record.accountId;
}

export function createDaemonOrganizationIssueTrackers(
  options: DaemonIntegrationSharedConnectionsOptions & {
    readonly readSignedInAccountId?: () => Promise<string | null>;
    readonly reportStale?: (error: unknown) => void;
    readonly now?: () => number;
  },
): OrganizationIssueTrackers {
  const { cloud, readCloudCredentials } = options;
  return createOrganizationIssueTrackers({
    reportStale: options.reportStale ?? logStaleChoice,
    ...(options.now && { now: options.now }),
    open: async () => {
      const credentials = cloud ? await readCloudCredentials?.() : null;
      if (!cloud) return null;
      if (!credentials) {
        const accountId = (await options.readSignedInAccountId?.()) ?? null;
        return accountId === null
          ? null
          : {
              accountId,
              release: () => undefined,
              read: () => Promise.reject(new Error(UNREADABLE_SESSION)),
            };
      }
      return {
        accountId: credentials.accountId,
        release: () => releaseFence(credentials.fence),
        read: async (projectId) => {
          try {
            const setup = IssueTrackerSetupSchema.parse(
              await callWebCoreJsonRpc({
                cloud,
                credentials,
                method: PROJECT_SETUP_READ,
                params: { projectId },
                fetcher: options.fetch ?? globalThis.fetch,
                teardownTimeoutMs:
                  options.webCoreTeardownTimeoutMs ??
                  WEB_CORE_TEARDOWN_TIMEOUT_MS,
                clientVersion: options.buildVersion ?? '0.0.0',
                notOfferedCode: 'core.catalog.capabilitySetup.hostUnattached',
                idempotency: 'none',
                timeoutMs: READ_TIMEOUT_MS,
                normalizeHostedSpoofs: true,
              }),
            );
            return setup.issueTracker ?? null;
          } catch (error) {
            if (isServerRefusal(error)) return NO_ORGANIZATION_ISSUE_TRACKER;
            if (isKind(error, ['capability_unavailable'])) return null;
            throw error;
          }
        },
      };
    },
  });
}
