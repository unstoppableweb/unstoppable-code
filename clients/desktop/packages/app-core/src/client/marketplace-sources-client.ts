import type {
  MarketplaceSourceType,
  PluginProvider,
  PluginProviderSupport,
} from '@canopy/protocol/plugins';
import type {
  MarketplaceSourceAddSession,
  MarketplaceSourceAddContext,
} from './marketplace-source-add';

export interface MarketplaceSourceActions {
  readonly update: boolean;
  readonly remove: boolean;
  readonly removeBlockedReason?: string;
}

export interface MarketplaceSourceError {
  readonly label: string;
  readonly message: string;
  readonly provider?: PluginProvider;
}

export type MarketplaceSourceStatus = {
  readonly note?: string;
} & (
  | {
      readonly state: 'valid' | 'syncing';
      readonly errors: readonly MarketplaceSourceError[];
    }
  | {
      readonly state: 'invalid';
      readonly errors: readonly [
        MarketplaceSourceError,
        ...MarketplaceSourceError[],
      ];
    }
);

export interface MarketplaceSourceProviderStatus {
  readonly state: 'valid' | 'invalid';
  readonly accepted: boolean;
  readonly pluginCount: number;
  readonly lastCheckedAt?: string;
  readonly error?: string;
}

export interface MarketplaceSourceProviderInstallState {
  readonly available: boolean;
  readonly installed: boolean;
  readonly enabled?: boolean;
  readonly version?: string;
  readonly error?: string;
  readonly installError?: string;
}

export interface MarketplaceSourcePluginInstallState {
  readonly externalSource: boolean;
  readonly hasContent: boolean;
  readonly providers: Readonly<
    Partial<Record<PluginProvider, MarketplaceSourceProviderInstallState>>
  >;
  readonly checkedAt?: string;
  readonly codexCompatDisabled?: boolean;
}

export interface MarketplaceSourcePlugin {
  readonly key: string;
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly categories?: readonly string[];
  readonly author?: string;
  readonly recommended?: boolean;
  readonly providerSupport?: PluginProviderSupport;
  readonly installState?: MarketplaceSourcePluginInstallState;
}

export interface MarketplaceSource {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly kind: MarketplaceSourceType;
  readonly sourceLabel: string;
  readonly sourceUrl?: string;
  readonly officialProvider?: 'Claude' | 'Codex';
  readonly status: MarketplaceSourceStatus;
  readonly lastUpdatedAt?: string;
  readonly pluginCount: number;
  readonly actions: MarketplaceSourceActions;
  readonly plugins: readonly MarketplaceSourcePlugin[];
  readonly providerStatus?: Readonly<
    Partial<Record<PluginProvider, MarketplaceSourceProviderStatus>>
  >;
}

export interface MarketplaceSourcesSnapshot {
  readonly sources: readonly MarketplaceSource[];
  readonly lastRefreshedAt: string;
}

export type MarketplaceSourceRemoveResult =
  | { readonly removed: true }
  | {
      readonly removed: false;
      readonly source: MarketplaceSource;
      readonly warning: string;
    };

export interface MarketplaceSourcePluginInstallResult {
  readonly sourceId: string;
  readonly plugin: MarketplaceSourcePlugin;
  readonly providerOutcomes: Readonly<
    Partial<
      Record<
        PluginProvider,
        { readonly installed: boolean; readonly error?: string }
      >
    >
  >;
}

export interface MarketplaceSourceProgress {
  readonly sourceId?: string;
  readonly pluginKey?: string;
  readonly operation: 'refresh' | 'update' | 'remove' | 'install';
  readonly status: 'running' | 'complete' | 'error';
  readonly message: string;
  readonly currentStep?: number;
  readonly totalSteps?: number;
}

export type MarketplaceSourceOperation = 'update' | 'remove' | 'install';

export interface MarketplaceSourceOperationsSnapshot {
  readonly operations: Readonly<Record<string, MarketplaceSourceOperation>>;
  readonly refreshing: boolean;
}

export function createMarketplaceSourceOperations(): {
  getSnapshot: () => MarketplaceSourceOperationsSnapshot;
  subscribe: (listener: () => void) => () => void;
  acquire: (
    sourceId: string | null,
    operation: MarketplaceSourceOperation,
  ) => (() => void) | null;
} {
  let snapshot: MarketplaceSourceOperationsSnapshot = {
    operations: {},
    refreshing: false,
  };
  const listeners = new Set<() => void>();
  const publish = (next: MarketplaceSourceOperationsSnapshot): void => {
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    acquire(sourceId, operation): (() => void) | null {
      if (
        snapshot.refreshing ||
        (sourceId === null
          ? Object.keys(snapshot.operations).length > 0
          : snapshot.operations[sourceId] !== undefined)
      )
        return null;
      publish(
        sourceId === null
          ? { ...snapshot, refreshing: true }
          : {
              ...snapshot,
              operations: { ...snapshot.operations, [sourceId]: operation },
            },
      );
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const operations = { ...snapshot.operations };
        if (sourceId !== null) delete operations[sourceId];
        publish({
          operations,
          refreshing: sourceId === null ? false : snapshot.refreshing,
        });
      };
    },
  };
}

export type MarketplaceSourceOperations = ReturnType<
  typeof createMarketplaceSourceOperations
>;

export interface MarketplaceSourcesClient {
  createAddSession?(
    context?: MarketplaceSourceAddContext,
  ): MarketplaceSourceAddSession;
  readonly operations?: MarketplaceSourceOperations;
  cachedSnapshot?(): MarketplaceSourcesSnapshot | null;
  list(): Promise<MarketplaceSourcesSnapshot>;
  refreshAll(): Promise<MarketplaceSourcesSnapshot>;
  update(sourceId: string): Promise<MarketplaceSource>;
  remove(sourceId: string): Promise<MarketplaceSourceRemoveResult>;
  installPlugin?(
    sourceId: string,
    pluginKey: string,
  ): Promise<MarketplaceSourcePluginInstallResult>;
  subscribeSnapshot?(
    listener: (snapshot: MarketplaceSourcesSnapshot) => void,
  ): () => void;
  subscribeProgress?(
    listener: (progress: MarketplaceSourceProgress) => void,
  ): () => void;
}
