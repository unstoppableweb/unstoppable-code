/**
 * Lane 7 slice 7.9j (CAN-9913): registers the integration credential write
 * domain in the Lane 7 seam. The gate is
 * `DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS`. Importing this module activates
 * the registration as a side effect.
 *
 * Keep this file's scope narrow: selection gate + gateway registration only.
 */

import {
  createIntegrationCredentialDaemonRoute,
  type IntegrationCredentialDaemonRoute,
} from '../lib/daemon-integration-credential-seam-route';
import {
  registerDaemonDomainCutover,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

registerDaemonDomainCutover<IntegrationCredentialDaemonRoute>(
  DAEMON_DOMAIN_IDS.integrationCredential,
  createIntegrationCredentialDaemonRoute,
);

export type { IntegrationCredentialDaemonRoute };
