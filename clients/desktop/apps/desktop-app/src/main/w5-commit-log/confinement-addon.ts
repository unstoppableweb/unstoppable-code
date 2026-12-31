import { posix, win32 } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { getCanopyRuntimeMode } from '@canopy/execution-engine/canopy-paths';
import type { CanopyRuntimeMode } from '@canopy/protocol/brand';

/** The build's `.cache/native-owned-child`, fixed when main is bundled. */
declare const __CANOPY_OWNED_CHILD_SOURCE_DIR__: string | undefined;

const ADDON = 'core-owned-child.node';

export interface W5ConfinementAddonHost {
  readonly os: PlatformOperatingSystem | null;
  readonly runtimeMode: CanopyRuntimeMode;
  readonly arch: string;
  /** Electron's `process.resourcesPath`; absent outside Electron. */
  readonly resourcesPath: string | undefined;
  /** Where `build:owned-child` writes, from the build, never the cwd. */
  readonly sourceDirectory: string | undefined;
}

/**
 * win32: the owned-child addon serving handle-confined W5 capture reads (the
 * one `electron-daemon-host.ts` loads), staged under `resources/cli`, or the
 * `build:owned-child` output in a dev runtime. Undefined elsewhere, or when
 * the location is unknown, which refuses capture as `confinement-unavailable`.
 *
 * The dev test is `getCanopyRuntimeMode()`, not Electron's `app.isPackaged`:
 * offline maintenance bundles this host outside Electron, where `electron`
 * has no `app`. In Electron both test for the default `electron` binary. They
 * differ only for an unpackaged `rc` build, which finds no addon in
 * Electron's own resources and refuses capture rather than read unconfined.
 */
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

/**
 * The owned-child addon on any host OS, found as
 * {@link selectW5ConfinementAddon} finds it on win32: under
 * `resources/cli`, or the `build:owned-child` output in a dev runtime.
 */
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

/** This process's addon location; see {@link selectW5ConfinementAddon}. */
export function hostW5ConfinementAddon(): string | undefined {
  return selectW5ConfinementAddon(currentAddonHost());
}

/** This process's addon location; see {@link selectOwnedChildAddon}. */
export function hostOwnedChildAddon(): string | undefined {
  return selectOwnedChildAddon(currentAddonHost());
}

/**
 * Electron uses `app.isPackaged`, not the compiled release flavor, so
 * unpackaged `rc` launches still load the checkout addon. UI automation
 * stages the same architecture-specific layout under its isolated lane root
 * instead. Only an unpackaged E2E build can use that explicit root.
 */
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
      // Match productDaemonTargets in scripts/lib/e2e-daemon-product-bridge.mjs.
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
