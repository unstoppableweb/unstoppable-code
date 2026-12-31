import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import { workspaceContextStoreOf } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  createDaemonResourceContextGuard,
  type DaemonResourceContextGuard,
  type ResourceContextAccount,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  findLocalInstallReceipt,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import {
  decideResourceContext,
  normalizeResourceContextSubjectName,
} from '@canopy/execution-engine/lib/resource-context-policy';

/** Execution-engine's portable policy core, which main's service also runs. */
export const resourceContextPolicy = {
  classifyResourceOwner,
  decideResourceContext,
  normalizeResourceContextSubjectName,
};

export const daemonResourceContextPolicy = resourceContextPolicy;

/** The organization a hosted resource's owner belongs to, or null. */
export function ownerOrganizationId(owner: unknown): string | null {
  const classified = classifyResourceOwner(owner, { strict: true });
  return typeof classified === 'object' ? classified.organizationId : null;
}

/** The custody record as main's account store reads it for the policy. */
export async function readResourceContextAccount(
  cloudAccount: DaemonCloudAccountServices,
): Promise<ResourceContextAccount> {
  const read = await cloudAccount.custody.read();
  if (read.kind === 'unavailable')
    return { status: 'unavailable', entry: null };
  const record = read.kind === 'ok' ? read.document.record : null;
  if (!record) return { status: 'ok', entry: null };
  const list = (value: unknown): unknown[] =>
    Array.isArray(value) ? value : [];
  return {
    status: 'ok',
    entry: {
      accountId: record.accountId,
      personalOrganizationId: record.personalOrganizationId,
      capabilities: list(record.entry.capabilities).filter(
        (capability): capability is string => typeof capability === 'string',
      ),
      organizations: list(record.entry.organizations).flatMap(
        (organization: unknown) => {
          const id =
            typeof organization === 'object' &&
            organization !== null &&
            'id' in organization
              ? organization.id
              : undefined;
          return typeof id === 'string' ? [{ id }] : [];
        },
      ),
    },
  };
}

/**
 * CAN-9911 R1: the daemon's resource context guard over its own workspace
 * context, Cloud account custody and the install receipts main writes (read
 * only). Null without them: the daemon checks nothing, as before, and main
 * keeps its checks before the send.
 */
export function createDaemonCollectionResourceContextGuard(options: {
  workspaceContext?: RuntimeModule;
  cloudAccount?: DaemonCloudAccountServices;
  dataRoot?: string;
}): DaemonResourceContextGuard | null {
  const { cloudAccount, dataRoot } = options;
  const context =
    options.workspaceContext &&
    workspaceContextStoreOf(options.workspaceContext);
  if (!context || !cloudAccount || !dataRoot) return null;
  const receipts = join(dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
  return createDaemonResourceContextGuard({
    policy: resourceContextPolicy,
    context,
    account: () => readResourceContextAccount(cloudAccount),
    findReceipt: (family, localId) =>
      findLocalInstallReceipt(receipts, family, localId),
    // Bounded at 15 s, and over once the caller has gone.
    refresh: (signal) =>
      cloudAccount.refresher.refresh(
        AbortSignal.any([
          AbortSignal.timeout(15e3),
          ...(signal ? [signal] : []),
        ]),
      ),
  });
}
