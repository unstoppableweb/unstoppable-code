import type {
  CanopyJsonValue,
  CatalogPluginMarketplaceRemoveResult,
} from '@canopy/protocol/canopy-core';
import {
  CatalogHostRefusedError,
  type CatalogSourceRecord,
  type CoreCatalogHost,
} from './host';
import type {
  MarketplaceMutationLock,
  StoredPluginCatalog,
} from './marketplace-service';

export interface CatalogSourceDeleteHostOptions {
  readonly lock: MarketplaceMutationLock;
  readonly listSources: () => Promise<CatalogSourceRecord[]>;
  readonly readCatalog: () => Promise<StoredPluginCatalog | null>;
  readonly remove: (request: {
    readonly id: string;
    readonly providers: readonly ('claude' | 'codex')[];
  }) => Promise<CatalogPluginMarketplaceRemoveResult>;
}

export type CatalogSourceDeleteHost = Pick<CoreCatalogHost, 'deleteSource'>;

export const SOURCE_REMOVAL_FAILED = 'The marketplace could not be removed.';

const MARKETPLACE_NOT_FOUND = /^Marketplace ".*" not found\.$/;

function providerFailed(message: string): CatalogHostRefusedError {
  return new CatalogHostRefusedError(
    'source-provider-failed',
    Object.assign(new Error(message), { code: 'execution_failed' }),
  );
}

function unverifiableRevision(sourceId: string): CatalogSourceRecord {
  return {
    sourceId,
    displayName: sourceId,
    locator: { kind: 'git', repository: sourceId, ref: null },
    providers: ['claude', 'codex'],
    enabled: true,
    revision: Number.NaN,
    lastRefresh: { state: 'never' },
  };
}

export function createCatalogSourceDeleteHost(
  options: CatalogSourceDeleteHostOptions,
): CatalogSourceDeleteHost {
  const isUnlistedCachedRow = async (sourceId: string): Promise<boolean> => {
    const catalog = await options.readCatalog();
    const row = catalog?.marketplaces.find((entry) => entry.id === sourceId);
    return row !== undefined && row.builtIn !== true && row.curated !== true;
  };

  return {
    deleteSource: ({ sourceId, providers, guard }) =>
      options.lock.run(async () => {
        const current =
          (await options.listSources()).find(
            (source) => source.sourceId === sourceId,
          ) ?? null;
        const verdict = guard(current);
        if (verdict === 'absent') {
          if (!(await isUnlistedCachedRow(sourceId)))
            throw new CatalogHostRefusedError('source-not-found');
          if (guard(unverifiableRevision(sourceId)) !== 'proceed')
            throw new CatalogHostRefusedError('source-conflict');
        }
        if (verdict === 'builtin')
          throw new CatalogHostRefusedError('source-builtin');
        if (verdict === 'conflict')
          throw new CatalogHostRefusedError('source-conflict');
        const removal = await options.remove({ id: sourceId, providers });
        if (!removal.success || removal.data === undefined) {
          const message = removal.success
            ? SOURCE_REMOVAL_FAILED
            : (removal.error ?? SOURCE_REMOVAL_FAILED);
          if (MARKETPLACE_NOT_FOUND.test(message))
            throw new CatalogHostRefusedError('source-not-found');
          throw providerFailed(message);
        }
        const outcomes = removal.data.providerOutcomes;
        const outcomeFor = (
          provider: 'claude' | 'codex',
        ): Readonly<Record<string, CanopyJsonValue>> | undefined => {
          const outcome =
            outcomes && typeof outcomes === 'object' && !Array.isArray(outcomes)
              ? outcomes[provider]
              : undefined;
          return outcome &&
            typeof outcome === 'object' &&
            !Array.isArray(outcome)
            ? outcome
            : undefined;
        };
        const errors = providers.flatMap((provider) => {
          const error = outcomeFor(provider)?.error;
          return typeof error === 'string' ? [`${provider}: ${error}`] : [];
        });
        if (errors.length > 0) throw providerFailed(errors.join('; '));
        return {
          removedProviders: [...removal.data.removedProviders],
          alreadyAbsent: providers.every(
            (provider) => outcomeFor(provider)?.alreadyAbsent === true,
          ),
        };
      }),
  };
}
