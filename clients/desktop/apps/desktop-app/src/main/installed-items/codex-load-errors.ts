import { isPathInside } from '../lib/path-safety';
import { codexMarketplaceRootFromPath } from '../plugins/codex-marketplace-paths';

/** A Codex marketplace the installed catalog reads Codex state for. */
export interface TrackedCodexMarketplace {
  /** The catalog's recorded Codex manifest path, when it has one. */
  readonly marketplacePath?: string | null;
  /** The manifest path Codex reported for the matched listing, when loaded. */
  readonly listedPath?: string | null;
}

/**
 * Whether a Codex load failure may belong to a marketplace the installed
 * catalog depends on. A failure inside a tracked marketplace's root, or any
 * failure while a tracked marketplace has no known root, leaves that
 * marketplace's Codex state unknown. A failure in a Codex marketplace the
 * catalog does not track (for example a broken entry in `config.toml` that
 * Canopy never installed from) says nothing about tracked plugins, so it must
 * not make every installed item's status unreadable.
 */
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
    // Unknown root: nothing can be ruled out for this marketplace.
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

/**
 * The catalog's Codex marketplaces that Codex knows: accepted by Codex or
 * returned in its listing. A Codex-compatible catalog Codex never registered
 * has no Codex state to lose.
 */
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
