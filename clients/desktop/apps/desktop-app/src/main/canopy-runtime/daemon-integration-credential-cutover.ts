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
