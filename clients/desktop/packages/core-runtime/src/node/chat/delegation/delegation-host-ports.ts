import type { PlatformOperatingSystem } from '../../../platform/platform-services';

/** What the delegation store reads from its host: the OS and the brand's tool namespace. */
export interface DelegationHostPorts {
  readonly operatingSystem: () => PlatformOperatingSystem | null;
  readonly toolsNamespace: string;
}

/**
 * The delegation store reads its host only through the ports its host
 * installed. With none installed every read refuses, so no permission or
 * rename rule is ever chosen without the host's answer.
 */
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

let installed: DelegationHostPorts | undefined;

/** Installs the host's ports once; installing the same ports again is a no-op. */
export function installDelegationHostPorts(ports: DelegationHostPorts): void {
  if (installed === undefined) {
    installed = ports;
    return;
  }
  if (
    installed.operatingSystem !== ports.operatingSystem ||
    installed.toolsNamespace !== ports.toolsNamespace
  )
    throw new DelegationHostPortsConflictError();
}

function hostPorts(): DelegationHostPorts {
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
