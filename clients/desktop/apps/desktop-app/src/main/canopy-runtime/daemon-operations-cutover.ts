/**
 * Lane 7 slice 1 (CAN-9913, CAN-9905): registers the operations domain in the
 * Lane 7 seam. The gate is DAEMON_OPERATION_LEDGER_PLATFORMS — the same map
 * desktop-runtime.ts used inline before this seam existed. Importing this
 * module activates the registration as a side-effect.
 *
 * Keep this file's scope narrow: selection gate + adapter construction only.
 * Callers that hold a service reference (desktop-runtime.ts) remain responsible
 * for the adapter's lifetime.
 */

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

/**
 * Returns the daemon-backed operation adapter when the platform hosts the
 * operation ledger on the daemon (every platform), null otherwise.
 *
 * This factory deliberately ignores CANOPY_DAEMON_RUNTIME: the daemon composes
 * the operation-ledger owner only on DAEMON_OPERATION_LEDGER_PLATFORMS, and
 * the daemon must hold the ledger wherever main sends operation calls. Off
 * that map, requireDaemonOperationAdapter refuses (main has no local ledger).
 */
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

/**
 * The operations adapter for the desktop runtime (CAN-9905). The daemon owns
 * the ledger on every platform and Electron main keeps no local ledger, so a
 * platform without daemon ownership refuses instead of opening one.
 */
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
