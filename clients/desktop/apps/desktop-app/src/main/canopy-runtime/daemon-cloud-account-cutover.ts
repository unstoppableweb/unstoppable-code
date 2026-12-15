/**
 * Lane 7 slice 7.8 (CAN-9913, CAN-6997): registers the cloud-account domain in
 * the Lane 7 seam. The gate is CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED —
 * the same selection flag daemon-account-provisioning.ts uses. Importing this
 * module activates the registration as a side effect.
 *
 * Keep this file's scope narrow: selection gate + gateway registration only.
 */

import {
  createCloudAccountDaemonRoute,
  type CloudAccountDaemonRoute,
} from '../canopy-cloud/daemon-account-provisioning';
import {
  registerDaemonDomainCutover,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

registerDaemonDomainCutover<CloudAccountDaemonRoute>(
  DAEMON_DOMAIN_IDS.cloudAccount,
  createCloudAccountDaemonRoute,
);

export type { CloudAccountDaemonRoute };
