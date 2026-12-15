import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CodexAdminClient } from '@canopy/core-runtime/node/catalog/codex-admin-client';
import type {
  MarketplaceMutationLock,
  MarketplaceProviderPort,
  MarketplaceRecord,
  MarketplaceScanPort,
  MarketplaceServiceOptions,
  StoredPluginCatalog,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { parseInstallSource } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  PROVIDER_CLI_TIMEOUT_MS,
  type ProviderLaunchPort,
} from '@canopy/core-runtime/node/catalog/provider-launch';
import { readPluginCacheIndexAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  mergeProviderPluginFacets,
  providerStatus,
} from '@canopy/execution-engine/node/plugins/marketplace-facets';
import { CORE_CATALOG_PLUGIN_WRITE_CODES } from '@canopy/protocol/canopy-core';
import type { ShareAdmissionGate } from './catalog-cache-writes';

/*
 * CAN-9911 S4: `core.catalog.pluginMarketplace.remove`, and so main's
 * `core.catalog.source.delete`, through the bundled CLIs. The saved-selection
 * prune stays main's: the daemon's port records nothing, and main schedules
 * it after a routed reply whose row is gone (`marketplace: null`).
 */

type Environment = Readonly<Record<string, string | undefined>>;
type Provider = 'claude' | 'codex';
/** The stored row fields a removal recomputes. */
interface Row {
  readonly id: string;
  readonly installLocation: string;
  readonly plugins: readonly {
    readonly facets: Partial<Record<Provider, unknown>>;
  }[];
  readonly providerStatus: Record<Provider, unknown>;
}

const errorText = (error: unknown): string =>
  (
    (error instanceof Error ? error.message : String(error)) ||
    'Codex did not remove the marketplace.'
  ).slice(0, 4096);

async function text(stream?: NodeJS.ReadableStream): Promise<string> {
  let out = '';
  for await (const chunk of stream ?? []) out += String(chunk);
  return out;
}

/** Main's removeClaudeMarketplace and removeCodexMarketplace legs. */
export function createMarketplaceProviderUnregister(options: {
  readonly launcher: ProviderLaunchPort;
  readonly codex: CodexAdminClient;
}): MarketplaceProviderPort['unregister'] {
  return async (provider, name) => {
    if (provider === 'codex')
      return options.codex
        .request('marketplace/remove', { marketplaceName: name })
        .then(
          () => ({ accepted: true, marketplaceName: name }),
          (error: unknown) => {
            const message = errorText(error);
            return /(not found|unknown marketplace|not installed|no marketplace|not configured or installed)/i.test(
              message,
            )
              ? { accepted: true, alreadySatisfied: true }
              : { accepted: false, error: message };
          },
        );
    const child = await options.launcher.launch({
      provider: 'claude',
      args: ['plugin', 'marketplace', 'remove', name],
      timeoutMs: PROVIDER_CLI_TIMEOUT_MS,
    });
    child.stdin.end();
    const [out, err, exit] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      child.exited,
    ]);
    // The service reads a Claude "not found" as already absent.
    return exit.code === 0
      ? { accepted: true }
      : {
          accepted: false,
          error: (
            err.trim() ||
            out.trim() ||
            `Claude exited with ${exit.signal ?? `code ${exit.code}`}.`
          ).slice(0, 4096),
        };
  };
}

/** The service ports a removal reads: Claude's registry, the copy index, facets. */
export function marketplaceRemovalPorts(options: {
  readonly dataRoot: string;
  readonly environment: Environment;
}): Pick<MarketplaceServiceOptions, 'identities' | 'readIndex' | 'prune'> &
  Pick<MarketplaceScanPort, 'withoutProviders'> {
  const dir =
    options.environment.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
  const readJson = async (file: string): Promise<unknown> =>
    JSON.parse(await readFile(file, 'utf8')) as unknown;
  const known = (): Promise<Record<string, { installLocation?: unknown }>> =>
    readJson(join(dir, 'plugins', 'known_marketplaces.json')) as never;
  return {
    identities: {
      readRegistry: async () => ({
        ids: Object.keys(await known()),
        complete: true,
      }),
      readManifest: async (id) => {
        const root = (await known())[id]?.installLocation;
        if (typeof root !== 'string') throw new Error('Not registered.');
        return readJson(join(root, '.claude-plugin', 'marketplace.json'));
      },
      parseSource: parseInstallSource,
      // An unreadable manifest already keeps every legacy copy in this plan.
      taintEvidence: () => undefined,
    },
    readIndex: async () => {
      const read = await readPluginCacheIndexAsync(
        join(options.dataRoot, 'plugin-cache-index.json'),
      );
      return read.state === 'absent' ? { version: 1, entries: {} } : read.data;
    },
    // Main schedules it after the routed reply (CAN-9911 S4).
    prune: { scheduleForMarketplace: () => undefined },
    // Main's recomputeMarketplaceFromFacets with the removed facets cleared.
    withoutProviders: (record, removed) => {
      const row = record as unknown as Row;
      const facets = (provider: Provider): never[] =>
        removed.includes(provider)
          ? []
          : (row.plugins.flatMap((plugin) =>
              plugin.facets[provider] ? [plugin.facets[provider]] : [],
            ) as never[]);
      const status = (
        provider: Provider,
      ): ReturnType<typeof providerStatus> => {
        const kept = facets(provider).length > 0;
        const was = row.providerStatus[provider] as Parameters<
          typeof providerStatus
        >[1];
        return providerStatus(provider, {
          ...was,
          accepted: kept,
          pluginCount: facets(provider).length,
          marketplacePath: kept ? was.marketplacePath : undefined,
          installLocation: kept ? was.installLocation : undefined,
          error: kept ? undefined : was.error,
        });
      };
      const plugins = mergeProviderPluginFacets({
        marketplaceId: row.id,
        claudePlugins: facets('claude'),
        codexPlugins: facets('codex'),
      });
      const claude = status('claude');
      const codex = status('codex');
      return {
        ...row,
        installLocation:
          claude.installLocation ??
          codex.installLocation ??
          (plugins.length > 0 ? row.installLocation : ''),
        plugins,
        pluginCount: plugins.length,
        providerStatus: { claude, codex },
        validProviders: (['claude', 'codex'] as const).filter(
          (provider) =>
            (provider === 'claude' ? claude : codex).state === 'valid',
        ),
      } as unknown as MarketplaceRecord;
    },
  };
}

/** Pre-effect declines (main runs those), then the service's removal. */
export function createDaemonMarketplaceRemove(options: {
  readonly remove: CoreCatalogPluginWriteHost['removeMarketplace'];
  readonly assertAvailable: () => void;
  readonly readCatalog: () => Promise<StoredPluginCatalog | null>;
  readonly shareMayName: (repo: string) => Promise<boolean>;
  readonly lock: MarketplaceMutationLock;
  readonly shareGate: ShareAdmissionGate;
}): CoreCatalogPluginWriteHost['removeMarketplace'] {
  const declined = (
    code: (typeof CORE_CATALOG_PLUGIN_WRITE_CODES)[
      | 'hostUnattached'
      | 'hostDeclined'],
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      code,
      message: 'This marketplace is removed by the desktop app.',
      retry: { kind: 'never' },
    });
  return async (request) => {
    try {
      options.assertAvailable();
    } catch {
      throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached);
    }
    // As add: a share the daemon's Codex would pin is checked in the lock.
    return options.lock.run(() =>
      options.shareGate.run(async () => {
        const row = (await options.readCatalog())?.marketplaces.find(
          (entry) => entry.id === request.id,
        );
        if (
          row !== undefined &&
          (await options
            .shareMayName(row.sourceUrl ?? row.id)
            .catch(() => true))
        )
          throw declined(CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined);
        return options.remove(request);
      }),
    );
  };
}
