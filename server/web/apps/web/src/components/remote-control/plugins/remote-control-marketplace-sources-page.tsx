'use client';

import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { MarketplaceSourcesClient } from '@canopy/app-core/client';
import { useRouter } from 'next/navigation';
import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import { Button, ConfirmDialog } from '@canopy/ui-shared/components';
import {
  customizeDiscoveryTabs,
  marketplaceTypeTabs,
} from '@canopy/ui-shared/lib';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  MarketplaceSourceAddDialog,
  MarketplaceSourceDetail,
  MarketplaceSourcesList,
  MarketplacesManagePage,
  useMarketplaceSources,
  useMarketplaceSourcesAccess,
  EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS,
  type MarketplaceSourcePluginFilters,
} from '@canopy/ui-app/marketplace-sources';
import {
  registerMarketplaceSourceUpdateReviewer,
  type MarketplaceSourceUpdateReview,
} from '@/lib/canopy-client/marketplace-sources-http';
import { remoteControlMarketplaceDetailPath } from './marketplace-detail-breadcrumbs';
import { MarketplaceBreadcrumbs } from './marketplace-breadcrumbs';
import { MarketplaceHeader, useMarketplaceUiState } from './marketplace-ui';
import {
  marketplaceSourcesPath,
  marketplaceSourceDetailPath,
  marketplaceTabPath,
} from './marketplace-tabs';

export interface RemoteControlMarketplaceSourcesPageProps {
  /** Detail route when set; the list otherwise. */
  readonly sourceId?: string;
  readonly pluginDestinations?: Readonly<Record<string, string>>;
  readonly initialFilters?: MarketplaceSourcePluginFilters;
  readonly catalogQuery?: string;
  /** Shared custom agents, resolved on the server for the principal. */
  readonly sharedAgentsEnabled: boolean;
}

interface PendingReview {
  readonly client: MarketplaceSourcesClient;
  readonly review: MarketplaceSourceUpdateReview;
  readonly resolve: (accepted: boolean) => void;
}

function changeSummary(review: MarketplaceSourceUpdateReview): string {
  const parts = [
    review.added.length > 0 ? `${review.added.length} added` : null,
    review.changed.length > 0 ? `${review.changed.length} changed` : null,
    review.removed.length > 0 ? `${review.removed.length} removed` : null,
  ].filter((part): part is string => part !== null);
  return `Plugins: ${parts.join(', ')}. Updating pins the marketplace to the latest revision.`;
}

/**
 * Decides on a previewed cloud update before it is confirmed, so Update never
 * auto-confirms changes the user has not seen.
 */
function useUpdateReviewDialog(
  client: MarketplaceSourcesClient | null,
): JSX.Element | null {
  const [pending, setPending] = useState<PendingReview | null>(null);
  const pendingRef = useRef<PendingReview | null>(null);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);

  useEffect(() => {
    if (!client) return;
    const unregister = registerMarketplaceSourceUpdateReviewer(
      (review) =>
        new Promise<boolean>((resolve) => {
          pendingRef.current?.resolve(false);
          const next = { review, resolve, client };
          pendingRef.current = next;
          setPending(next);
        }),
    );
    return () => {
      unregister();
      pendingRef.current?.resolve(false);
      pendingRef.current = null;
      setPending(null);
    };
  }, [client]);

  if (!pending || pending.client !== client) return null;
  const settle = (accepted: boolean): void => {
    pending.resolve(accepted);
    pendingRef.current = null;
    setPending(null);
  };
  return (
    <ConfirmDialog
      title={
        <>
          Update{' '}
          <span className={REPLAY_MASK_CLASS}>{pending.review.sourceName}</span>
          ?
        </>
      }
      message={changeSummary(pending.review)}
      confirmLabel="Update"
      dataTestId="marketplace-source-update-review"
      confirmTestId="marketplace-source-update-confirm"
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  );
}

/**
 * The web Marketplaces tab (CAN-4262): the shared source list and detail over
 * the account's cloud marketplaces. Cloud sources have no plugin installs.
 */
export function RemoteControlMarketplaceSourcesPage({
  sourceId,
  catalogQuery = '',
  pluginDestinations,
  initialFilters,
  sharedAgentsEnabled,
}: RemoteControlMarketplaceSourcesPageProps): JSX.Element {
  const router = useRouter();
  const client = useOptionalCanopyClient();
  const canAdd =
    client?.capabilities.marketplaceSourceAdd === true &&
    typeof client.marketplaceSources?.createAddSession === 'function';
  const addClient = canAdd ? (client?.marketplaceSources ?? null) : null;
  const [add, setAdd] = useState({
    client: addClient,
    sourceId,
    catalogQuery,
    open: false,
  });
  const addCurrent =
    add.client === addClient &&
    add.sourceId === sourceId &&
    add.catalogQuery === catalogQuery;
  if (!addCurrent)
    setAdd({ client: addClient, sourceId, catalogQuery, open: false });
  const addOpen = addCurrent && add.open;
  const setAddOpen = (open: boolean): void =>
    setAdd({ client: addClient, sourceId, catalogQuery, open });
  const [filters, setFilters] = useState(
    initialFilters ?? EMPTY_MARKETPLACE_SOURCE_PLUGIN_FILTERS,
  );
  const access = useMarketplaceSourcesAccess();
  const state = useMarketplaceSources(access, {
    enabled: access.client !== null,
  });
  const ui = useMarketplaceUiState('sources');
  const reviewDialog = useUpdateReviewDialog(access.client);
  // New Customize (CAN-6809): its tabs, none selected here. Its list
  // view is the Marketplaces page (CAN-6814); the detail keeps its route.
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const tabs = useMemo(
    () =>
      discoveryEnabled
        ? customizeDiscoveryTabs(sharedAgentsEnabled)
        : marketplaceTypeTabs({
            agents: sharedAgentsEnabled,
            projectTemplates: true,
            sources: access.client !== null,
          }),
    [access.client, discoveryEnabled, sharedAgentsEnabled],
  );
  const source = sourceId
    ? state.sources?.find((entry) => entry.id === sourceId)
    : undefined;

  return (
    <main
      className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8"
      data-testid="remote-control-plugins-page"
    >
      {sourceId === undefined && discoveryEnabled ? (
        access.client === null ? (
          <p className="text-s fg-secondary">
            Marketplaces are not available right now.
          </p>
        ) : (
          // New Customize (CAN-6814): Marketplaces is its own page, opened
          // from Manage marketplaces… and from the old tab's links.
          <MarketplacesManagePage
            state={state}
            headerInset="none"
            back={{
              label: CUSTOMIZE_LABEL,
              onClick: () =>
                router.push(marketplaceTabPath('all', catalogQuery)),
            }}
            onAddMarketplace={canAdd ? () => setAddOpen(true) : undefined}
            onOpenSource={(id) =>
              router.push(marketplaceSourceDetailPath(id, catalogQuery))
            }
          />
        )
      ) : sourceId === undefined ? (
        <>
          <MarketplaceHeader
            ui={{ ...ui, query: catalogQuery }}
            tabs={tabs}
            activeFilter="sources"
            canAddCustomServer={false}
            onAddMarketplace={canAdd ? () => setAddOpen(true) : undefined}
          />
          <div className="pt-6" data-testid="plugins-marketplace-sources">
            {access.client === null ? (
              <p className="text-s fg-secondary">
                Marketplaces are not available right now.
              </p>
            ) : (
              <MarketplaceSourcesList
                state={state}
                addAction={
                  canAdd ? (
                    <Button
                      size="compact"
                      data-testid="marketplace-sources-add"
                      onClick={() => setAddOpen(true)}
                    >
                      Add marketplace
                    </Button>
                  ) : undefined
                }
                onOpenSource={(id) =>
                  router.push(marketplaceSourceDetailPath(id, catalogQuery))
                }
              />
            )}
          </div>
        </>
      ) : (
        <MarketplaceSourceDetail
          state={state}
          sourceId={sourceId}
          onOpenSource={(id) =>
            router.push(marketplaceSourceDetailPath(id, catalogQuery))
          }
          filters={filters}
          onFiltersChange={(next) => {
            setFilters(next);
            const path = marketplaceSourceDetailPath(sourceId, catalogQuery);
            const [pathname, query] = path.split('?');
            const params = new URLSearchParams(query);
            if (next.query) params.set('sourceQuery', next.query);
            if (next.category) params.set('sourceCategory', next.category);
            if (next.author) params.set('sourceAuthor', next.author);
            const suffix = params.toString();
            router.replace(`${pathname}${suffix ? `?${suffix}` : ''}`, {
              scroll: false,
            });
          }}
          canOpenPlugin={(_id, key) => pluginDestinations?.[key] !== undefined}
          onOpenPlugin={(_id, key) => {
            const destination = pluginDestinations?.[key];
            if (destination)
              router.push(remoteControlMarketplaceDetailPath(destination));
          }}
          onNavigateBack={() =>
            router.push(marketplaceSourcesPath(catalogQuery))
          }
          breadcrumbs={
            <MarketplaceBreadcrumbs
              items={[
                { label: CUSTOMIZE_LABEL, href: '/portal/plugins/marketplace' },
                {
                  label: 'Marketplaces',
                  href: marketplaceSourcesPath(catalogQuery),
                },
                { label: source?.name ?? 'Marketplace', privateLabel: true },
              ]}
            />
          }
        />
      )}
      {addOpen && addClient && (
        <MarketplaceSourceAddDialog
          client={addClient}
          onClose={() => setAddOpen(false)}
          onComplete={async (result, isCurrent) => {
            await state.reload();
            if (!isCurrent()) return;
            setAddOpen(false);
            router.push(
              marketplaceSourceDetailPath(result.sourceId, catalogQuery),
            );
          }}
        />
      )}
      {reviewDialog}
    </main>
  );
}
