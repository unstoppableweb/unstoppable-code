import * as path from 'node:path';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';
import { isPathInside } from '../lib/path-safety';
import { codexMarketplaceRootFromPath } from '../plugins/codex-marketplace-paths';

export interface TrackedCodexMarketplace {
  readonly marketplacePath?: string | null;
  readonly listedPath?: string | null;
}

export function hasTrackedCodexLoadError(
  loadErrors: ReadonlyArray<{ readonly marketplacePath: string }>,
  tracked: readonly TrackedCodexMarketplace[],
): boolean {
  if (loadErrors.length === 0 || tracked.length === 0) return false;
  const roots: string[] = [];
  for (const marketplace of tracked) {
    const root = codexMarketplaceRootFromPath(
      marketplace.marketplacePath ?? marketplace.listedPath,
    );
    if (root === null) return true;
    roots.push(root);
  }
  return loadErrors.some((failure) => {
    const failed = codexMarketplaceRootFromPath(failure.marketplacePath);
    return (
      failed !== null &&
      roots.some(
        (root) =>
          root === failed ||
          isPathInside(root, failed) ||
          isPathInside(failed, root),
      )
    );
  });
}

export const codexNameOf = ({
  name,
  providerStatus,
}: MarketplaceInfo): string => providerStatus.codex.marketplaceName ?? name;

function codexRootsOf({
  installLocation,
  sourceUrl,
  providerStatus: { codex },
}: MarketplaceInfo): string[] {
  return [
    codexMarketplaceRootFromPath(codex.marketplacePath),
    codex.installLocation,
    installLocation,
    sourceUrl,
  ].flatMap((root) =>
    root && path.isAbsolute(root) ? [path.resolve(root)] : [],
  );
}

function checkoutNameOf(root: string): string | undefined {
  const parent = path.dirname(root);
  return path.basename(parent) === 'marketplaces' &&
    path.basename(path.dirname(parent)) === '.tmp'
    ? path.basename(root)
    : undefined;
}

export function mayBeLoadErrorOf(
  marketplace: MarketplaceInfo,
  failure: { readonly marketplacePath: string },
  catalog: readonly MarketplaceInfo[],
): boolean {
  const found = codexMarketplaceRootFromPath(failure.marketplacePath);
  if (found === null) return true;
  const failed = path.resolve(found);
  const checkout = checkoutNameOf(failed);
  if (
    checkout === codexNameOf(marketplace) ||
    codexRootsOf(marketplace).some(
      (root) =>
        root === failed ||
        isPathInside(root, failed) ||
        isPathInside(failed, root),
    )
  )
    return true;
  if (
    checkout !== undefined &&
    marketplace.providerStatus.codex.marketplaceName !== undefined
  )
    return false;
  return !catalog.some(
    (other) =>
      other !== marketplace &&
      (checkout === codexNameOf(other) || codexRootsOf(other).includes(failed)),
  );
}

export function trackedCodexMarketplaces(
  catalog: ReadonlyArray<{
    readonly name: string;
    readonly plugins: ReadonlyArray<{
      readonly facets?: { readonly codex?: unknown };
    }>;
    readonly providerStatus?: {
      readonly codex?: {
        readonly accepted?: boolean;
        readonly marketplaceName?: string;
        readonly marketplacePath?: string;
      };
    };
  }>,
  listed: ReadonlyArray<{
    readonly name: string;
    readonly path?: string | null;
  }>,
): TrackedCodexMarketplace[] {
  return catalog.flatMap((marketplace) => {
    if (!marketplace.plugins.some((plugin) => plugin.facets?.codex)) return [];
    const provider = marketplace.providerStatus?.codex;
    const match = listed.find((entry) =>
      provider?.marketplacePath
        ? entry.path === provider.marketplacePath
        : entry.name === (provider?.marketplaceName ?? marketplace.name),
    );
    if (!match && provider?.accepted !== true) return [];
    return [
      {
        marketplacePath: provider?.marketplacePath ?? null,
        listedPath: match?.path ?? null,
      },
    ];
  });
}
