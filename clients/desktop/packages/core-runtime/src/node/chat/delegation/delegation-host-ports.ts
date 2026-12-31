import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import {
  emptyChatInstallSlot,
  installIntoChatSlot,
  type ChatInstallSlot,
} from '../install-slot';

export interface DelegationHostPorts {
  readonly operatingSystem: () => PlatformOperatingSystem | null;
  readonly toolsNamespace: string;
}

export class DelegationHostPortsUnavailableError extends Error {
  readonly code = 'delegation_host_ports_unavailable';

  constructor() {
    super('No host ports are installed for delegation');
    this.name = 'DelegationHostPortsUnavailableError';
  }
}

export class DelegationHostPortsConflictError extends Error {
  readonly code = 'delegation_host_ports_conflict';

  constructor() {
    super('Different host ports are already installed for delegation');
    this.name = 'DelegationHostPortsConflictError';
  }
}

const portsSlot: ChatInstallSlot<DelegationHostPorts> =
  emptyChatInstallSlot<DelegationHostPorts>();

export function installDelegationHostPorts(
  ports: DelegationHostPorts,
): () => void {
  return installIntoChatSlot(portsSlot, ports, {
    conflict: () => new DelegationHostPortsConflictError(),
    same: (installed, next) =>
      installed.operatingSystem === next.operatingSystem &&
      installed.toolsNamespace === next.toolsNamespace,
  });
}

function hostPorts(): DelegationHostPorts {
  const installed = portsSlot.installed;
  if (installed === undefined) throw new DelegationHostPortsUnavailableError();
  return installed;
}

export function delegationHostOperatingSystem(): PlatformOperatingSystem | null {
  return hostPorts().operatingSystem();
}

export const delegationBrand: {
  readonly tools: { readonly namespace: string };
} = {
  get tools() {
    return { namespace: hostPorts().toolsNamespace };
  },
};
