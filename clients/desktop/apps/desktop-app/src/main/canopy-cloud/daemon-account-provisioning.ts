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

/**
 * The app's daemon account provisioning (CAN-6997): every sign-in change of
 * this app reaches the daemons it is connected to, after the app's own store
 * committed it. Nothing here runs before account authority is selected.
 */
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
    // An unreadable store provisions nothing rather than a sign-out.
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

/** Whether launch admission may describe account routes as daemon-served. */
export function isDaemonCloudAccountAuthorityActive(
  client: DaemonCloudAccountClient,
): boolean {
  return daemonCloudAccountRoute.provisioned(client);
}

/**
 * Whether cloud-account custody reconciliation positively confirmed a
 * signed-out desktop against empty or cleared daemon custody (CAN-9905).
 */
export function isDaemonCloudAccountSignedOutConfirmed(
  client?: DaemonCloudAccountClient,
): boolean {
  return daemonCloudAccountRoute.signedOutConfirmed(client);
}

/**
 * Resolves live custody state on `client`'s daemon instance (`runtimeId` +
 * `daemonEpoch`) matching `entry` for bound connector-read requests (CAN-9909).
 */
export function resolveDaemonCloudAccountCustodyBinding(
  client: DaemonCloudAccountClient,
  entry: ClientCloudAccountEntry,
): Promise<DaemonCloudAccountCustodyBinding | undefined> {
  return daemonCloudAccountRoute.currentCustodyBinding(client, entry);
}

/**
 * Subscribe to daemon cloud-account custody reconciliation settlements so
 * downstream policy routes refresh after sign-in, sign-out, or initial
 * signed-out confirmation lands on the daemon (CAN-9905).
 */
export function subscribeDaemonCloudAccountReconciled(
  listener: () => void,
): () => void {
  return daemonCloudAccountRoute.subscribeReconciled(listener);
}

/** Settles verification before launch, without gating the client's sign-in. */
export function daemonCloudAccountAdmissionIdentity(
  client: DaemonCloudAccountClient,
): Promise<string | undefined> {
  return daemonCloudAccountRoute.admissionIdentity(client);
}

/**
 * The cloud-account daemon route gateway returned by the Lane 7 seam
 * (CAN-9913, CAN-6997). Callers resolving it through
 * `getDaemonDomainRoute(DAEMON_DOMAIN_IDS.cloudAccount)` share this module's
 * provisioning route when account authority composition is selected, or get
 * `null` when unselected.
 */
export interface CloudAccountDaemonRoute {
  readonly observe: (session: DaemonCloudAccountSession) => void;
  readonly provisioned: (client: DaemonCloudAccountClient) => boolean;
  readonly admissionIdentity: (
    client: DaemonCloudAccountClient,
  ) => Promise<string | undefined>;
  /** Whether an undefined admission was a definite refusal (CAN-9913). */
  readonly admissionRefused: (client: DaemonCloudAccountClient) => boolean;
  /** The admitted custody's fresh digest and generation (CAN-9909). */
  readonly custodyFence: (
    client: DaemonCloudAccountClient,
    identity: string,
  ) => Promise<string | undefined>;
}

/**
 * Returns the cloud-account daemon route gateway when daemon account
 * authority composition is selected, or `null` when unselected (CAN-9913).
 * Called by the Lane 7 cutover factory.
 */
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
