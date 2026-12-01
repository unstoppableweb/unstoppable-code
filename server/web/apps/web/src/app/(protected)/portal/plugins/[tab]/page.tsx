import { CUSTOMIZE_LABEL } from '@canopy/protocol/ui-labels';
import type { Metadata } from 'next';
import { notFound, redirect, permanentRedirect } from 'next/navigation';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isCanopySharedCustomAgentsEnabledForBrowserUser } from '@/lib/feature-flags/agents';
import { isMcpAccountConnectionsEnabledForBrowserUser } from '@/lib/feature-flags/mcp-account-connections';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';
import { loadMarketplaceCatalog } from '@/lib/marketplace/marketplace-catalog';
import { buildMarketplaceListMetadata } from '@/lib/marketplace/marketplace-metadata';
import {
  customizeDiscoveryLegacyRedirect,
  marketplaceListPath,
  marketplaceDirectoryRedirect,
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
import { isCustomizeDiscoveryEnabledForRequest } from '@/lib/marketplace/customize-discovery.server';
import { RouteJsonLd } from '@/components/seo/json-ld';
import {
  buildBreadcrumbJsonLd,
  buildWebPageJsonLd,
} from '@/lib/seo/structured-data';

interface TabPageProps {
  params: Promise<{ tab: string }>;
  searchParams: Promise<MarketplaceSearchParams>;
}

/**
 * Public list metadata (CAN-2989). The protected layout is noindex by
 * default; this page opts itself in, and only for the public catalog: a search
 * is noindex, and the canonical omits tracking, empty query and page 1. No
 * session is resolved here.
 */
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

/**
 * The one web Marketplace: `/portal/plugins/marketplace` and its kind tabs,
 * for accounts and guests alike.
 *
 * A guest (no session, or an anonymous browser session) gets the public
 * catalog the server loaded here and nothing account-scoped; an account keeps
 * its flags, desktop inventory and shares on top of the same catalog. Kind
 * tabs are searched and paged by the server, so the tab, `q` and `page` all
 * live in the URL.
 */
export default async function PortalPluginsTabPage({
  params,
  searchParams,
}: TabPageProps) {
  const [{ tab }, search] = await Promise.all([params, searchParams]);
  // Unknown tabs 404 before any session or catalog read.
  const normalized = normalizeMarketplaceParams(tab, search);
  if (normalized === null) notFound();
  const canonicalDirectory = marketplaceDirectoryRedirect(tab, search);
  if (canonicalDirectory) permanentRedirect(canonicalDirectory);

  const [principal, brand] = await Promise.all([
    resolvePortalPluginsPrincipal(),
    getBrandForCurrentRequest(),
  ]);
  // New Customize (CAN-6809) removed these tabs: an old link lands on All
  // with the matching filter rather than on a tab that is not on screen.
  const legacyRedirect = customizeDiscoveryLegacyRedirect(
    normalized.tab,
    normalized.query,
  );
  if (
    legacyRedirect !== null &&
    (await isCustomizeDiscoveryEnabledForRequest(principal.kind))
  )
    redirect(legacyRedirect);
  if (tab === 'pipelines' && principal.kind === 'guest') {
    redirect(
      marketplaceListPath('workflows', normalized.query, normalized.page),
    );
  }
  // An account's first-screen reads (CAN-3751), started before the page's own
  // reads and not awaited here: the page renders without them and takes them
  // as they stream in. A guest reads nothing account-scoped.
  const firstScreen =
    principal.kind === 'account' && (await firstScreenWanted())
      ? loadPluginsFirstScreen()
      : null;
  const [
    catalog,
    accountMcpEnabled,
    sharedAgentsEnabled,
    marketplaceSourcesEnabled,
    viewer,
  ] = await Promise.all([
    loadMarketplaceCatalog(principal, brand.id, normalized.tab, search),
    // REG-3007: lists the curated MCP catalog and account connections
    // whether or not a desktop is paired. Guests read no account flag.
    principal.kind === 'account'
      ? isMcpAccountConnectionsEnabledForBrowserUser(principal.user)
      : false,
    // CAN-3009: shared agents list only behind their rollout flag. Public
    // agents do not depend on it; the catalog reports those itself.
    principal.kind === 'account'
      ? isCanopySharedCustomAgentsEnabledForBrowserUser(principal.user)
      : false,
    // CAN-4262: the Marketplaces tab lists the account's cloud sources only.
    principal.kind === 'account' ? isCloudPluginMarketplacesEnabled() : false,
    principal.kind === 'account' ? firstScreenUser() : null,
  ]);
  // Only an authoritative listing can say a page is out of range; a failed
  // one reports no redirect, so an outage never bounces the visitor.
  if (catalog.paging.redirectPage !== null) {
    redirect(
      marketplaceListPath(
        normalized.tab,
        catalog.paging.query,
        catalog.paging.redirectPage,
        { discover: normalized.discover },
      ),
    );
  }

  const props = {
    // A guest owns no pipelines, so the route always lists discovery for one.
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
        {/* Account inventory and search results are never published as entities. */}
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
