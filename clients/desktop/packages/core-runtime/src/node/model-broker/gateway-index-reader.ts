import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type {
  CloudAccountAuthority,
  CloudAccountAuthorityRead,
} from '../cloud-account/authority';
import { hasCloudAccountCredential } from '../cloud-account/record';
import type { ModelGatewayCustody } from '../vault/model-gateway-custody';
import {
  daemonLocalModelGatewayProjection,
  daemonModelGatewayAccount,
  resolveDaemonModelGatewayIndex,
  type DaemonModelGatewayAccount,
  type DaemonModelGatewayDeviceOptOuts,
  type DaemonModelGatewayIndex,
} from './gateway-index';
import type { DaemonGatewayDeviceUseReader } from './gateway-route-authority';

export interface DaemonModelGatewayIndexPorts {
  readonly custody: Pick<ModelGatewayCustody, 'readDevice'>;
  readonly cloudAccount?: Pick<CloudAccountAuthority, 'read'>;
  readonly deviceUse?: DaemonGatewayDeviceUseReader;
}

export interface DaemonModelGatewayIndexRead {
  readonly index: DaemonModelGatewayIndex;
  readonly account: DaemonModelGatewayAccount | null;
  readonly cloud: CloudAccountAuthorityRead | null;
}

export async function readDaemonModelGatewayIndex(
  ports: DaemonModelGatewayIndexPorts,
): Promise<DaemonModelGatewayIndexRead | undefined> {
  const cloud = ports.cloudAccount ? await ports.cloudAccount.read() : null;
  if (cloud?.kind === 'unavailable') return undefined;
  const account =
    cloud?.kind === 'ok' && hasCloudAccountCredential(cloud.record)
      ? daemonModelGatewayAccount(cloud.record)
      : null;
  let local: ReturnType<typeof daemonLocalModelGatewayProjection> = null;
  if (normalizeUuid(account?.personalOrganizationId) === null) {
    const device = await ports.custody.readDevice();
    if (device.kind !== 'ok') return undefined;
    local = daemonLocalModelGatewayProjection(
      device.gateway,
      device.gatewayKind,
    );
  }
  let optOuts: DaemonModelGatewayDeviceOptOuts | undefined;
  try {
    optOuts = await ports.deviceUse?.read();
  } catch {
    optOuts = undefined;
  }
  return {
    index: resolveDaemonModelGatewayIndex(account, local, optOuts),
    account,
    cloud,
  };
}
