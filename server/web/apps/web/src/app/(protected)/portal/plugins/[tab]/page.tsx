import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import type { Metadata } from 'next';
import { notFound, redirect, permanentRedirect } from 'next/navigation';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { loadMarketplaceCatalog } from '@/lib/marketplace/marketplace-catalog';
import { buildMarketplaceListMetadata } from '@/lib/marketplace/marketplace-metadata';
import {
  marketplaceListPath,
  marketplaceDirectoryRedirect,
  marketplacePagerPath,
  normalizeMarketplaceParams,
  type MarketplaceSearchParams,
} from '@/lib/marketplace/marketplace-params';
import { getRequestOrigin } from '@/lib/request-origin';
import { MARKETPLACE_TAB_FILTERS } from '@/components/remote-control/plugins/marketplace-tabs';
import { RemoteControlPluginsPage } from '@/components/remote-control/plugins/remote-control-plugins-page';
import { FirstScreenPluginsPage } from '@/components/remote-control/plugins/first-screen-plugins-page';
import { loadPluginsFirstScreen } from '@/lib/first-screen/plugins-first-screen.server';
import {
  firstScreenSource,
  firstScreenUser,
  firstScreenWanted,
} from '@/lib/first-screen/first-screen-read.server';
import { resolvePortalPluginsPrincipal } from '../plugins-access';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildBreadcrumbJsonLd,
  buildWebPageJsonLd,
} from '@/lib/seo/structured-data';

interface TabPageProps {
  params: Promise<{ tab: string }>;
  searchParams: Promise<MarketplaceSearchParams>;
}

export async function generateMetadata({
  params,
  searchParams,
}: TabPageProps): Promise<Metadata> {
  const [{ tab }, search, brand, origin] = await Promise.all([
    params,
    searchParams,
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildMarketplaceListMetadata({ brand, origin }, tab, search);
}

export default async function PortalPluginsTabPage({
  params,
  searchParams,
}: TabPageProps) {
  const [{ tab }, search] = await Promise.all([params, searchParams]);
  const normalized = normalizeMarketplaceParams(tab, search);
  if (normalized === null) notFound();
  const canonicalDirectory = marketplaceDirectoryRedirect(tab, search);
  if (canonicalDirectory) permanentRedirect(canonicalDirectory);

  const [principal, brand] = await Promise.all([
    resolvePortalPluginsPrincipal(),
    getBrandForCurrentRequest(),
  ]);
  if (tab === 'pipelines' && principal.kind === 'guest') {
    redirect(
      marketplaceListPath('workflows', normalized.query, normalized.page),
    );
  }
  const firstScreen =
    principal.kind === 'account' && (await firstScreenWanted())
      ? loadPluginsFirstScreen()
      : null;
  const accountMcpEnabled = principal.kind === 'account';
  const sharedAgentsEnabled = principal.kind === 'account';
  const [catalog, marketplaceSourcesEnabled, viewer] = await Promise.all([
    loadMarketplaceCatalog(principal, brand.id, normalized.tab, search),
    principal.kind === 'account' ? isCloudPluginMarketplacesEnabled() : false,
    principal.kind === 'account' ? firstScreenUser() : null,
  ]);
  if (catalog.paging.redirectPage !== null) {
    redirect(
      marketplacePagerPath(
        normalized.tab,
        catalog.paging.query,
        catalog.paging.redirectPage,
        { discover: normalized.discover },
        search,
      ),
    );
  }

  const props = {
    pipelinesHome:
      normalized.tab === 'pipelines' &&
      !normalized.discover &&
      principal.kind === 'account',
    catalog,
    initialFilter: MARKETPLACE_TAB_FILTERS[normalized.tab],
    accountMcpEnabled,
    sharedAgentsEnabled,
    marketplaceSourcesEnabled,
    guest: principal.kind === 'guest',
    viewerId: viewer?.externalId ?? null,
    viewerContextKey:
      principal.kind === 'account' ? principal.user.authGeneration : null,
    remoteControlEntitled:
      principal.kind === 'account' && principal.remoteControlEntitled,
  };
  if (principal.kind === 'guest')
    return (
      <>
        {normalized.query === '' &&
          normalized.page === 1 &&
          catalog.paging.status === 'available' && (
            <RouteJsonLd
              entities={[
                buildWebPageJsonLd({
                  canonicalPath: marketplaceListPath(normalized.tab, '', 1),
                  canonicalScope: 'app',
                  name: CUSTOMIZE_LABEL,
                  type: 'CollectionPage',
                }),
                buildBreadcrumbJsonLd(
                  [
                    {
                      name: CUSTOMIZE_LABEL,
                      canonicalPath: marketplaceListPath(normalized.tab, '', 1),
                    },
                  ],
                  'app',
                ),
              ]}
            />
          )}
        <RemoteControlPluginsPage {...props} />
      </>
    );
  return (
    <FirstScreenPluginsPage
      {...props}
      firstScreen={firstScreenSource(firstScreen)}
      account={{
        accountKey: principal.user.id,
        authGeneration: principal.user.authGeneration,
      }}
    />
  );
}
