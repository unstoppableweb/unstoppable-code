import type {
  CatalogRecommendedConnectorsDismissResult,
  CatalogRecommendedConnectorsListResult,
  RecommendedConnectorScope,
} from '@canopy/protocol/canopy-core';

/**
 * What the signed-in member's organizations recommend they connect with their
 * own accounts (CAN-8460): `core.catalog.recommendedConnectors.list` and
 * `.dismiss`, served by the web core. Desktop reaches them through main and
 * the browser through its web-core connection; shared UI never knows which.
 *
 * A read that fails rejects. It never resolves as an empty list, so a caller
 * can't mistake an unreadable read for "nothing recommended".
 */
export interface RecommendedConnectorsClient {
  list(filter?: {
    readonly organizationId?: string;
    readonly projectId?: string;
  }): Promise<CatalogRecommendedConnectorsListResult>;
  /**
   * The same read for a cue (a dot or count elsewhere in the app), which
   * never changes which account later writes act for. Absent where `list`
   * already binds nothing.
   */
  peek?(filter?: {
    readonly organizationId?: string;
    readonly projectId?: string;
  }): Promise<CatalogRecommendedConnectorsListResult>;
  /**
   * Calls `listener` when what a read would answer may have changed: the
   * signed-in account changed, or a Not now, Undo or Use here landed. Cues
   * drop what they show and read again. Returns the unsubscribe.
   */
  onChange?(listener: () => void): () => void;
  /**
   * Sets or clears the member's own Not now. Pass the same key when retrying
   * the same intent, so a retry after a lost reply replays it.
   */
  dismiss(request: {
    readonly scope: RecommendedConnectorScope;
    readonly serverKey: string;
    readonly dismissed: boolean;
    readonly idempotencyKey: string;
  }): Promise<CatalogRecommendedConnectorsDismissResult>;
  /**
   * Turns on the member's account of a recommended connector in one project
   * of this host, unless one of their accounts of it is already selected
   * there, checked inside the write: Use here never replaces a choice.
   * `replaceConfigIds` are their other accounts of the connector, dropped
   * there (CAN-6229). Absent where the host can't write project defaults for
   * this account; desktop serves it, web follows in phase 04c. A write after
   * the account changed is refused.
   */
  /**
   * An opaque token for the account behind the latest unfiltered read, the
   * one Needs you shows; it changes when another account's read replaces it.
   * A Use here run captures it at its start and stops when it moves.
   */
  accountSession?(): string | undefined;
  useHere?(request: {
    readonly projectId: string;
    readonly ref: { readonly serverId: string; readonly configId: string };
    readonly replaceConfigIds: readonly string[];
    /**
     * The owner the recommendation was read for; a project bound elsewhere
     * since is left alone (`excluded`). A tracked organization project names
     * its project; a cloud workspace names the organization only.
     */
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
