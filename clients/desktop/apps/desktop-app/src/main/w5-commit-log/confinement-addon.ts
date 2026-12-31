import { posix, win32 } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { getCanopyRuntimeMode } from '@canopy/execution-engine/canopy-paths';
import type { CanopyRuntimeMode } from '@canopy/protocol/brand';

declare const __CANOPY_OWNED_CHILD_SOURCE_DIR__: string | undefined;

const ADDON = 'core-owned-child.node';

export interface W5ConfinementAddonHost {
  readonly os: PlatformOperatingSystem | null;
  readonly runtimeMode: CanopyRuntimeMode;
  readonly arch: string;
  readonly resourcesPath: string | undefined;
  readonly sourceDirectory: string | undefined;
}

export function selectW5ConfinementAddon(
  host: W5ConfinementAddonHost,
): string | undefined {
  return host.os === 'win32' ? selectOwnedChildAddon(host) : undefined;
}

const WINDOWS_ADDON_TARGET_BY_ARCH: Readonly<
  Record<string, 'win32-x64' | 'win32-arm64'>
> = {
  x64: 'win32-x64',
  arm64: 'win32-arm64',
};

export function selectOwnedChildAddon(
  host: W5ConfinementAddonHost,
): string | undefined {
  if (host.os === null) return undefined;
  const path = host.os === 'win32' ? win32 : posix;
  if (host.runtimeMode === 'dev') {
    if (host.sourceDirectory === undefined) return undefined;
    const target =
      host.os === 'win32'
        ? WINDOWS_ADDON_TARGET_BY_ARCH[host.arch]
        : `${host.os}-${host.arch}`;
    return target === undefined
      ? undefined
      : path.join(host.sourceDirectory, target, ADDON);
  }
  return host.resourcesPath === undefined
    ? undefined
    : path.join(host.resourcesPath, 'cli', ADDON);
}

export function hostW5ConfinementAddon(): string | undefined {
  return selectW5ConfinementAddon(currentAddonHost());
}

export function hostOwnedChildAddon(): string | undefined {
  return selectOwnedChildAddon(currentAddonHost());
}

export function selectElectronOwnedChildAddon(
  isPackaged: boolean,
  host: Omit<W5ConfinementAddonHost, 'runtimeMode'> = currentAddonHost(),
): string | undefined {
  let sourceDirectory = host.sourceDirectory;
  if (!isPackaged && typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
    const laneRoot = process.env.CANOPY_E2E_LANE_RUNTIME_ROOT;
    if (laneRoot !== undefined) {
      const path = host.os === 'win32' ? win32 : posix;
      const validLaneRoot =
        host.os === 'win32'
          ? /^[A-Za-z]:[\\/]/.test(laneRoot)
          : path.isAbsolute(laneRoot);
      if (!validLaneRoot) {
        return undefined;
      }
      sourceDirectory = path.join(laneRoot, '.cache/native-owned-child');
    }
  }
  return selectOwnedChildAddon({
    ...host,
    sourceDirectory,
    runtimeMode: isPackaged ? 'prod' : 'dev',
  });
}

function currentAddonHost(): W5ConfinementAddonHost {
  return {
    os: hostOperatingSystem(),
    runtimeMode: getCanopyRuntimeMode(),
    arch: process.arch,
    resourcesPath:
      typeof process.resourcesPath === 'string'
        ? process.resourcesPath
        : undefined,
    sourceDirectory:
      typeof __CANOPY_OWNED_CHILD_SOURCE_DIR__ === 'string'
        ? __CANOPY_OWNED_CHILD_SOURCE_DIR__
        : undefined,
  };
}
