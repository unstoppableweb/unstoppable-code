import type {
  CatalogRecommendedConnectorsDismissResult,
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScope,
} from '@canopy/protocol/canopy-core';

export interface RecommendedConnectorsClient {
  list(filter?: {
    readonly organizationId?: string;
    readonly projectId?: string;
  }): Promise<CatalogRecommendedConnectorsListResult>;
  peek?(filter?: {
    readonly organizationId?: string;
    readonly projectId?: string;
  }): Promise<CatalogRecommendedConnectorsListResult>;
  onChange?(listener: () => void): () => void;
  dismiss(request: {
    readonly scope: RecommendedConnectorScope;
    readonly serverKey: string;
    readonly dismissed: boolean;
    readonly idempotencyKey: string;
  }): Promise<CatalogRecommendedConnectorsDismissResult>;
  accountSession?(): string | undefined;
  useHere?(request: {
    readonly projectId: string;
    readonly ref: { readonly serverId: string; readonly configId: string };
    readonly replaceConfigIds: readonly string[];
    readonly expectedOwner: {
      readonly organizationId: string;
      readonly projectId?: string;
    };
  }): Promise<{
    readonly outcome:
      | 'added'
      | 'skipped'
      | 'unchanged'
      | 'excluded'
      | 'unresolved';
  }>;
}
