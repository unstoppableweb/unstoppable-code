'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type { RemoteControlRelatedCatalog } from '@/lib/marketplace/catalog-contract';
import { useRouter } from 'next/navigation';
import {
  Button,
  ComponentSection,
  DetailFactError,
  DetailRelatedProvider,
} from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import {
  CustomizeRelatedSection,
  useResourceContext,
  type CustomizeRelatedSubject,
} from '@canopy/ui-app/capability';
import { useBrand } from '@/components/brand-provider';
import { useRemoteControlMarketplaceShares } from './use-remote-control-marketplace-shares';
import { useRemoteControlMarketplaceAutomations } from './use-remote-control-marketplace-automations';
import { remoteControlMarketplaceDetailPath } from './marketplace-detail-breadcrumbs';
import {
  buildMarketplaceEntries,
  entryPath,
  NO_DESKTOP_ROWS,
  WebMcpServerLogo,
} from './remote-control-plugins-page';

const NO_RUN_REASONS: ReadonlyMap<string, string> = new Map();

const RelatedCatalogContext = createContext<RemoteControlRelatedCatalog | null>(
  null,
);

/**
 * The catalog lanes the plugins layout read for every page's Related; `null`
 * for a guest, who has no Related.
 */
export function RemoteControlRelatedCatalogProvider({
  catalog,
  children,
}: {
  catalog: RemoteControlRelatedCatalog | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <RelatedCatalogContext.Provider value={catalog}>
      {children}
    </RelatedCatalogContext.Provider>
  );
}

/** Marketplace entries with a cloud detail page, using the list's routes. */
export function useRemoteControlRelatedSection(
  subject: UnifiedPluginEntry | CustomizeRelatedSubject | undefined,
): ReactNode {
  const brand = useBrand();
  const router = useRouter();
  const { personalOrganizationId } = useResourceContext();
  const catalog = useContext(RelatedCatalogContext);
  // Related reads the account's shares and automations, so it is the
  // account's: the plugins layout supplies its catalog only for an account.
  // A guest has no lists to read and no Related (CAN-9812).
  const enabled = catalog !== null;
  const shares = useRemoteControlMarketplaceShares({
    enabled,
    agentsEnabled: true,
    query: '',
  });
  const automations = useRemoteControlMarketplaceAutomations({
    enabled,
    query: '',
  });
  const listed = useMemo(() => {
    const entries = buildMarketplaceEntries({
      viewerId: catalog?.viewerId ?? null,
      personalOrganizationId,
      ...NO_DESKTOP_ROWS,
      curatedMcpServers: [],
      accountConnections: null,
      sharedAutomations: automations.shared,
      curatedAutomations: automations.curated,
      curatedPipelines: [],
      sharedSkills: shares.skills,
      sharedPipelines: shares.pipelines,
      sharedCollections: shares.collections,
      sharedAgents: shares.agents,
      sharedPlugins: shares.plugins,
      sharedProjectTemplates: shares.projectTemplates,
      cloudMarketplaces: catalog?.systemMarketplaces ?? [],
      cloudCuratedPlugins: catalog?.curatedPlugins ?? [],
      appName: brand.displayName,
      pipelineRunUnavailable: NO_RUN_REASONS,
    });
    const paths = new Map<string, string>();
    for (const entry of entries) {
      const path = entryPath(entry, NO_DESKTOP_ROWS.mcpServers);
      if (path !== null)
        paths.set(entry.id, remoteControlMarketplaceDetailPath(path));
    }
    return { entries: entries.filter((entry) => paths.has(entry.id)), paths };
  }, [
    personalOrganizationId,
    brand.displayName,
    catalog,
    shares,
    automations.shared,
    automations.curated,
  ]);
  const failed =
    shares.failedKinds.length > 0 ||
    automations.failed ||
    catalog?.failed === true;
  const retry = (): void => {
    if (shares.failedKinds.length > 0) shares.retry();
    if (automations.failed) automations.retry();
    // The catalog lanes are the layout's server read.
    if (catalog?.failed === true) router.refresh();
  };
  // Unknown is not empty: the section waits for every source's first read.
  const pending =
    Object.values(shares.paging).some((paging) => paging.loadingMore) ||
    automations.loadingMore;
  // Prefer tile metadata when present. The detail already knows its subject
  // even when the browse results don't include it.
  const shown =
    subject && !('ref' in subject)
      ? (listed.entries.find((entry) => entry.id === subject.id) ?? subject)
      : subject;
  const failure = failed ? (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-s">
      <DetailFactError
        error="Couldn’t load every related item"
        testId="customize-related-error"
      />
      <span aria-hidden>·</span>
      <Button variant="link" onClick={retry}>
        Try again
      </Button>
    </span>
  ) : null;
  if (!enabled) return null;
  if (!shown)
    return failure ? (
      <div data-testid="customize-related-section">
        <ComponentSection title="Related">{failure}</ComponentSection>
      </div>
    ) : null;
  return (
    <CustomizeRelatedSection
      subject={shown}
      entries={listed.entries}
      McpServerLogoComponent={WebMcpServerLogo}
      loading={pending}
      {...(failure ? { failure } : {})}
      onOpenEntry={(entry) => {
        const path = listed.paths.get(entry.id);
        if (path) router.push(path);
      }}
    />
  );
}

/** Hands the page's Related to the shared layout, which shows it last. */
export function RemoteControlRelatedProvider({
  subject,
  children,
}: {
  /** The page's tile entry. */
  subject: UnifiedPluginEntry | undefined;
  children: ReactNode;
}): JSX.Element {
  const related = useRemoteControlRelatedSection(subject);
  if (related === null) return <>{children}</>;
  return (
    <DetailRelatedProvider related={related}>{children}</DetailRelatedProvider>
  );
}
