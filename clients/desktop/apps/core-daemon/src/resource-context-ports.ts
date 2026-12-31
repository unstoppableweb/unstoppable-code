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
import { createW5OrgProjectLinksWorkspaces } from '@canopy/core-runtime/node/org-projects/links-service';
import {
  createResourceContextTargetResolver,
  type ProjectOrgLinkResolver,
} from '@canopy/core-runtime/node/workspace/resource-context-target';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import {
  decideResourceContext,
  normalizeResourceContextSubjectName,
} from '@canopy/execution-engine/lib/resource-context-policy';

export const resourceContextPolicy = {
  classifyResourceOwner,
  decideResourceContext,
  normalizeResourceContextSubjectName,
};

export const daemonResourceContextPolicy = resourceContextPolicy;

export function ownerOrganizationId(owner: unknown): string | null {
  const classified = classifyResourceOwner(owner, { strict: true });
  return typeof classified === 'object' ? classified.organizationId : null;
}

export async function readResourceContextAccount(
  cloudAccount: Pick<DaemonCloudAccountServices, 'custody'>,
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
      organizations:
        record.entry.organizationsVerified !== false &&
        Array.isArray(record.entry.organizations)
          ? record.entry.organizations.flatMap((organization: unknown) => {
              const id =
                typeof organization === 'object' &&
                organization !== null &&
                'id' in organization
                  ? organization.id
                  : undefined;
              return typeof id === 'string' ? [{ id }] : [];
            })
          : undefined,
    },
  };
}

export interface WorkAccount extends ResourceContextAccount {
  readonly credentialGeneration?: number;
  readonly credentialRefused?: boolean;
}

interface WorkAccountSource {
  readonly authority: Pick<DaemonCloudAccountServices['authority'], 'read'>;
}

export async function readDaemonResourceContextAccount(
  cloudAccount: WorkAccountSource | undefined,
): Promise<WorkAccount> {
  if (!cloudAccount) return { status: 'ok', entry: null };
  return workAccountOf(await cloudAccount.authority.read());
}

export async function readLoggedInAccount(
  cloudAccount: WorkAccountSource | undefined,
): Promise<WorkAccount> {
  if (!cloudAccount) return { status: 'ok', entry: null };
  const read = await cloudAccount.authority.read();
  return read.kind === 'inactive'
    ? { status: 'ok', entry: null }
    : workAccountOf(read);
}

function workAccountOf(
  read: Awaited<ReturnType<WorkAccountSource['authority']['read']>>,
): WorkAccount {
  if (read.kind !== 'ok') return { status: 'unavailable', entry: null };
  const { record, provenance, credentialGeneration } = read;
  if (!record) return { status: 'ok', entry: null };
  const credentialRefused =
    read.credentialRefused === true || read.sessionExpired;
  const verified =
    !credentialRefused &&
    read.policyUnavailable !== true &&
    provenance?.credentialGeneration === credentialGeneration &&
    provenance.credential === 'accepted' &&
    provenance.membership === true &&
    record.entry.organizationsVerified === true &&
    Array.isArray(record.entry.organizations);
  return {
    status: 'ok',
    credentialGeneration,
    credentialRefused,
    entry: {
      accountId: record.accountId,
      capabilities: Array.isArray(record.entry.capabilities)
        ? record.entry.capabilities.filter(
            (value): value is string => typeof value === 'string',
          )
        : [],
      ...(verified && {
        personalOrganizationId: record.personalOrganizationId,
        organizations: record.organizationIds.map((id) => ({ id })),
      }),
    },
  };
}

interface GuardOptions {
  workspaceContext?: RuntimeModule;
  cloudAccount?: DaemonCloudAccountServices;
  dataRoot?: string;
}

function createGuard(
  options: GuardOptions,
  resolveTarget?: ReturnType<typeof createResourceContextTargetResolver>,
): DaemonResourceContextGuard | null {
  const { cloudAccount, dataRoot } = options;
  const context =
    options.workspaceContext &&
    workspaceContextStoreOf(options.workspaceContext);
  if (!context || !dataRoot) return null;
  const receipts = join(dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
  return createDaemonResourceContextGuard({
    policy: resourceContextPolicy,
    context,
    account: () =>
      cloudAccount
        ? readResourceContextAccount(cloudAccount)
        : Promise.resolve<ResourceContextAccount>({
            status: 'unavailable',
            entry: null,
          }),
    findReceipt: (family, localId) =>
      findLocalInstallReceipt(receipts, family, localId),
    refresh: (signal) =>
      cloudAccount
        ? cloudAccount.refresher.refresh(
            AbortSignal.any([
              AbortSignal.timeout(15e3),
              ...(signal ? [signal] : []),
            ]),
          )
        : Promise.resolve({ outcome: 'inactive' }),
    ...(resolveTarget ? { resolveTarget } : {}),
  });
}

export function createDaemonCollectionResourceContextGuard(
  options: GuardOptions,
): DaemonResourceContextGuard | null {
  return options.cloudAccount ? createGuard(options) : null;
}

export function createDaemonAgentResourceContextGuard(
  options: GuardOptions & {
    readonly dataRoot: string;
    readonly personalOrgLink?: ProjectOrgLinkResolver;
  },
): DaemonResourceContextGuard | null {
  const { personalOrgLink } = options;
  return createGuard(
    options,
    createResourceContextTargetResolver({
      workspaces: createW5OrgProjectLinksWorkspaces(options.dataRoot),
      ...(personalOrgLink ? { personalOrgLink } : {}),
    }),
  );
}
