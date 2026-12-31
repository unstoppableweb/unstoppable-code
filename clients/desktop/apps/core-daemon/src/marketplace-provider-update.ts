import type { CodexAdminClient } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import type {
  MarketplaceProviderOutcome,
  MarketplaceProviderPort,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import {
  PROVIDER_CLI_TIMEOUT_MS,
  type ProviderLaunchPort,
} from '@canopy/core-runtime/node/catalog/provider-launch';
import { validateMarketplaceRepoInput } from '@canopy/core-runtime/node/catalog/plugin-write-security';

/*
 * CAN-9911: the provider `update` leg of the daemon's marketplace writes, as
 * Electron main's updateClaudeMarketplace and upgradeCodexMarketplace run
 * them, through the bundled CLIs. Explicit marketplace writes decline
 * share-named sources before launch; `core.catalog.source.refresh` supplies
 * `skipLfsSmudge` and `codexUpdateGuard` so Claude runs with Git LFS smudging
 * off and Codex never fetches a share-named remote.
 */

async function text(stream?: NodeJS.ReadableStream): Promise<string> {
  let out = '';
  for await (const chunk of stream ?? []) out += String(chunk);
  return out;
}

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 4096);

export function createMarketplaceProviderUpdate(options: {
  readonly launcher: ProviderLaunchPort;
  readonly codex: CodexAdminClient;
  /** Refresh's client: pins every other Git marketplace (S2). */
  readonly pinned?: (name: string) => CodexAdminClient;
  /** CAN-9985: returns true when Claude's update must disable Git LFS smudge. */
  readonly skipLfsSmudge?: (name: string) => Promise<boolean>;
  /** CAN-10103: returns an immediate Codex outcome when a share guard skips upgrade. */
  readonly codexUpdateGuard?: (
    name: string,
  ) => Promise<MarketplaceProviderOutcome | null>;
}): MarketplaceProviderPort['update'] {
  const claude: MarketplaceProviderPort['update'] = async (_, name, caller) => {
    if (caller === 'refresh') validateMarketplaceRepoInput(name);
    const skipLfs = (await options.skipLfsSmudge?.(name)) === true;
    const child = await options.launcher.launch({
      provider: 'claude',
      args: ['plugin', 'marketplace', 'update', name],
      timeoutMs: PROVIDER_CLI_TIMEOUT_MS,
      ...(skipLfs && { environment: { GIT_LFS_SKIP_SMUDGE: '1' } }),
    });
    child.stdin.end();
    const [out, err, exit] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      child.exited,
    ]);
    if (exit.code === 0) return { accepted: true };
    return {
      accepted: false,
      error: (err.trim() || out.trim() || 'Claude refused it.').slice(0, 4096),
    };
  };
  const codex: MarketplaceProviderPort['update'] = async (_, name, caller) => {
    const guarded = await options.codexUpdateGuard?.(name);
    if (guarded) return guarded;
    const upgraded = await ((caller && options.pinned?.(name)) || options.codex)
      .request('marketplace/upgrade', { marketplaceName: name })
      .then(
        (value) =>
          value as {
            selectedMarketplaces?: readonly string[];
            errors?: readonly unknown[];
          },
        (error: unknown) => ({ failure: errorText(error) }),
      );
    const errors = 'failure' in upgraded ? [] : (upgraded.errors ?? []);
    const error =
      'failure' in upgraded
        ? upgraded.failure
        : errors.map((entry) => JSON.stringify(entry)).join('; ');
    const accepted =
      !('failure' in upgraded) &&
      (upgraded.selectedMarketplaces ?? []).includes(name) &&
      errors.length === 0;
    // CAN-10103: a `local` registration has nothing for Codex to fetch.
    if (!accepted && /not configured as a Git marketplace/i.test(error))
      return { accepted: true, alreadySatisfied: true, marketplaceName: name };
    return {
      accepted,
      marketplaceName: name,
      ...(error && { error: error.slice(0, 4096) }),
    };
  };
  return (provider, name, caller) =>
    (provider === 'claude' ? claude : codex)(provider, name, caller);
}
