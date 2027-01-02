import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import { cloudAccountEndpointAuthority } from '@canopy/protocol/canopy-core';
import { BRAND } from '@canopy/brand/current';
import { getCanopyCloudBaseUrl } from './config';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  readCanopyCloudAccountWithStatus,
  peekCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  isCanopyCloudSessionExpired,
  subscribeCanopyCloudSessionStatus,
} from './session-status';
import {
  createDaemonCloudAccountRoute,
  followAppCloudAccount,
  type ClientCloudAccountEntry,
  type DaemonCloudAccountClient,
  type DaemonCloudAccountCustodyBinding,
  type DaemonCloudAccountSession,
} from './daemon-account-route';

export const daemonCloudAccountRoute = createDaemonCloudAccountRoute({
  selected: CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED,
  credentialRejected: (apiKey) => {
    const current = peekCanopyCloudAccount();
    return current?.apiKey === apiKey && isCanopyCloudSessionExpired(current);
  },
  endpointAuthority: () =>
    cloudAccountEndpointAuthority({
      baseUrl: getCanopyCloudBaseUrl(),
      wellKnownNamespace: BRAND.web.wellKnownNamespace,
      apiNamespace: BRAND.web.apiNamespace,
    }),
  current: async () => {
    const read = await readCanopyCloudAccountWithStatus();
    if (read.status !== 'ok') throw read.error;
    return read.entry;
  },
  warn: (message) => logMainProcessWarn(message),
});

if (CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED)
  followAppCloudAccount(daemonCloudAccountRoute, {
    subscribeCommits: subscribeCanopyCloudAccountChanges,
    subscribeSessionStatus: subscribeCanopyCloudSessionStatus,
    peek: peekCanopyCloudAccount,
  });

export function isDaemonCloudAccountAuthorityActive(
  client: DaemonCloudAccountClient,
): boolean {
  return daemonCloudAccountRoute.provisioned(client);
}

export function isDaemonCloudAccountSignedOutConfirmed(
  client?: DaemonCloudAccountClient,
): boolean {
  return daemonCloudAccountRoute.signedOutConfirmed(client);
}

export function resolveDaemonCloudAccountCustodyBinding(
  client: DaemonCloudAccountClient,
  entry: ClientCloudAccountEntry,
): Promise<DaemonCloudAccountCustodyBinding | undefined> {
  return daemonCloudAccountRoute.currentCustodyBinding(client, entry);
}

export function subscribeDaemonCloudAccountReconciled(
  listener: () => void,
): () => void {
  return daemonCloudAccountRoute.subscribeReconciled(listener);
}

export function daemonCloudAccountAdmissionIdentity(
  client: DaemonCloudAccountClient,
): Promise<string | undefined> {
  return daemonCloudAccountRoute.admissionIdentity(client);
}

export interface CloudAccountDaemonRoute {
  readonly observe: (session: DaemonCloudAccountSession) => void;
  readonly provisioned: (client: DaemonCloudAccountClient) => boolean;
  readonly admissionIdentity: (
    client: DaemonCloudAccountClient,
  ) => Promise<string | undefined>;
  readonly admissionRefused: (client: DaemonCloudAccountClient) => boolean;
  readonly custodyFence: (
    client: DaemonCloudAccountClient,
    identity: string,
  ) => Promise<string | undefined>;
}

export function createCloudAccountDaemonRoute(): CloudAccountDaemonRoute | null {
  if (!CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED) return null;
  return {
    observe: (session) => daemonCloudAccountRoute.observe(session),
    provisioned: isDaemonCloudAccountAuthorityActive,
    admissionIdentity: daemonCloudAccountAdmissionIdentity,
    admissionRefused: (client) =>
      daemonCloudAccountRoute.admissionRefused(client),
    custodyFence: (client, identity) =>
      daemonCloudAccountRoute.custodyFence(client, identity),
  };
}
