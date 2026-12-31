import type {
  PlatformEndpointSemantics,
  PlatformEndpointServices,
  PlatformOperatingSystem,
  PlatformServices,
  PlatformSupportTier,
  PlatformTrashServices,
} from '@canopy/core-runtime';
import { createPlatformPathServices } from './paths';
import { createPowerServices, type PowerHostOptions } from './power';
import { createSecureFileServices } from './secure-files';
import {
  windowsProcessObserver,
  windowsProcessTerminator,
} from './supervision/windows-process';
import { createSupervisionServices } from './supervision';

export { processStartedAtMs } from './supervision/process-group-members';

interface HostPolicy {
  readonly tier: PlatformSupportTier;
  readonly endpointSemantics: PlatformEndpointSemantics;
}

const HOST_POLICIES: Readonly<Record<PlatformOperatingSystem, HostPolicy>> = {
  darwin: { tier: 'primary', endpointSemantics: 'filesystem-socket' },
  win32: { tier: 'primary', endpointSemantics: 'first-instance-pipe' },
  linux: { tier: 'primary', endpointSemantics: 'filesystem-socket' },
};

export interface PlatformHostOptions extends PowerHostOptions {
  readonly windowsProcessPath?: string;
  readonly trash?: PlatformTrashServices;
}

export type PlatformServicesErrorCode =
  | 'unsupported_platform'
  | 'endpoint_semantics_mismatch';

export class PlatformServicesError extends Error {
  override readonly name = 'PlatformServicesError';
  readonly code: PlatformServicesErrorCode;

  constructor(code: PlatformServicesErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function isPlatformOperatingSystem(
  platform: string,
): platform is PlatformOperatingSystem {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}

export function createPlatformServices(
  platform: string,
  endpoints: PlatformEndpointServices,
  host: PlatformHostOptions = {},
): PlatformServices {
  if (!isPlatformOperatingSystem(platform)) {
    throw new PlatformServicesError(
      'unsupported_platform',
      `No platform services for host platform "${platform}".`,
    );
  }
  const policy = HOST_POLICIES[platform];
  if (endpoints.semantics !== policy.endpointSemantics) {
    throw new PlatformServicesError(
      'endpoint_semantics_mismatch',
      `${platform} requires ${policy.endpointSemantics} endpoints.`,
    );
  }
  return Object.freeze({
    os: platform,
    tier: policy.tier,
    endpoints,
    secureFiles: createSecureFileServices(platform),
    paths: createPlatformPathServices(platform),
    supervision: createSupervisionServices(
      platform,
      platform === 'win32' && host.windowsProcessPath
        ? {
            windowsProcess: windowsProcessObserver(
              host.windowsProcessPath,
              host.ownedChildPath,
            ),
            windowsTerminate: windowsProcessTerminator(
              host.windowsProcessPath,
              host.ownedChildPath,
            ),
          }
        : {},
    ),
    power: createPowerServices(platform, host),
    ...(host.trash && { trash: host.trash }),
  });
}

export function hostPlatformOperatingSystem(): PlatformOperatingSystem {
  const platform: string = process.platform;
  if (!isPlatformOperatingSystem(platform)) {
    throw new PlatformServicesError(
      'unsupported_platform',
      `No platform services for host platform "${platform}".`,
    );
  }
  return platform;
}

export function hostPlatformArchitecture(): string {
  return process.arch;
}

export function hostPlatformServices(
  endpoints: PlatformEndpointServices,
  host: PlatformHostOptions = {},
): PlatformServices {
  return createPlatformServices(hostPlatformOperatingSystem(), endpoints, host);
}
