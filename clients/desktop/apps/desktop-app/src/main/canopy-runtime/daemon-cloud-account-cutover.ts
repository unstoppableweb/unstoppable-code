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
