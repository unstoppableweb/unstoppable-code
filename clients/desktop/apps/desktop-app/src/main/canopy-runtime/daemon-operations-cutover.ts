import { DAEMON_OPERATION_LEDGER_PLATFORMS } from '@canopy/core-runtime/node/operations/ledger-path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  createDaemonCoreOperationAdapter,
  type CoreOperationAdapter,
} from './core-operation-adapter';
import {
  getDaemonPipelineOwnerClient,
  replaceDaemonOwnerConnection,
} from './electron-daemon-owner';
import {
  registerDaemonDomainCutover,
  requireDaemonDomainRoute,
  DAEMON_DOMAIN_IDS,
} from './electron-daemon-runtime-client';

function operationsDomainFactory(): CoreOperationAdapter | null {
  if (!DAEMON_OPERATION_LEDGER_PLATFORMS[hostPlatformOperatingSystem()])
    return null;
  return createDaemonCoreOperationAdapter({
    ownerClient: getDaemonPipelineOwnerClient,
    replaceConnection: replaceDaemonOwnerConnection,
  });
}

registerDaemonDomainCutover<CoreOperationAdapter>(
  DAEMON_DOMAIN_IDS.operations,
  operationsDomainFactory,
);

export function requireDaemonOperationAdapter(): CoreOperationAdapter {
  const adapter = requireDaemonDomainRoute<CoreOperationAdapter>(
    DAEMON_DOMAIN_IDS.operations,
  );
  if (!adapter)
    throw new Error(
      `CAN-9905: the operation ledger is daemon-owned; ${hostPlatformOperatingSystem()} has no daemon ledger owner`,
    );
  return adapter;
}
