'use client';

import {
  marketplaceDisplayName,
  marketplacePublisherDisplayName,
} from '@canopy/ui-shared/lib/official-marketplace-products';
import {
  useCallback,
  useMemo,
  type JSX,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  DetailPageActions,
  type PluginDetailComponentContent,
  type PluginDetailReadComponent,
} from '@canopy/ui-shared/components';
import {
  ALWAYS_OFFERED_PLUGIN_HARNESSES,
  pluginHarnessRows,
  type PluginHarnessRow,
} from '@canopy/plugin-interop/harness-support';
import {
  marketplacePluginLogo,
  PluginDetailHost,
  type PluginDetailHostPlugin,
} from '@canopy/ui-app/capability';
import {
  catalogPluginFileUrl,
  type CatalogPluginDetailModel,
} from '@/lib/marketplace/catalog-plugin-detail-model';
import { safeFetchJson } from '@/lib/remote-control/safe-fetch';
import { WebMcpServerLogo } from '../remote-control-plugins-page';
import { isSafeExternalImageUrl } from '../safe-image-url';

/**
 * Web adapter that mounts the shared `PluginDetailHost` over the public
 * catalog's account of a plugin (CAN-2989). It supplies data, navigation, and
 * anonymous reads only; all detail UI is the shared host's.
 *
 * Nothing here talks to a paired desktop or to `/api/cloud`: the model is
 * server-loaded from the brand-visible catalog and component documents come
 * from the anonymous, eligibility-gated catalog file route.
 */

const COMPONENT_READ_TIMEOUT_MS = 15_000;

function CatalogMarkdownImage({
  src,
  alt,
}: ComponentPropsWithoutRef<'img'>): JSX.Element | null {
  // Do not forward upstream srcset or relative paths to the visitor's browser.
  return typeof src === 'string' && isSafeExternalImageUrl(src) ? (
    <img src={src} alt={alt ?? ''} referrerPolicy="no-referrer" />
  ) : null;
}

const CATALOG_MARKDOWN_OPTIONS = { overrides: { img: CatalogMarkdownImage } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the file route's JSON before it reaches the shared renderer. */
export function parseCatalogComponentContent(
  value: unknown,
): PluginDetailComponentContent | null {
  if (!isRecord(value)) return null;
  const { frontmatter, body, truncated } = value;
  if (
    typeof body !== 'string' ||
    new Blob([body]).size > 256 * 1024 ||
    !isRecord(frontmatter) ||
    (truncated !== undefined && typeof truncated !== 'boolean')
  )
    return null;
  const textLimits: Readonly<Record<string, number>> = {
    name: 256,
    description: 4096,
    'argument-hint': 256,
    model: 256,
    license: 256,
    compatibility: 256,
  };
  for (const [key, field] of Object.entries(frontmatter)) {
    if (key === 'user-invocable' || key === 'disable-model-invocation') {
      if (typeof field !== 'boolean') return null;
    } else if (
      !Object.hasOwn(textLimits, key) ||
      typeof field !== 'string' ||
      Array.from(field).length > textLimits[key] ||
      /[\u0000-\u001f\u007f]/u.test(field)
    )
      return null;
  }
  return {
    frontmatter,
    body,
    ...(truncated === true ? { truncated: true } : {}),
  };
}

/**
 * Lazy component reads against the anonymous catalog file route. Every
 * failure (network, timeout, non-OK status, malformed JSON) resolves `null`,
 * which the shared content renders as its stock "couldn't load" state; a read
 * never rejects, so a late response after navigation cannot surface as an
 * unhandled rejection.
 */
export function createCatalogReadComponent(
  model: Pick<
    CatalogPluginDetailModel,
    'marketplaceId' | 'pluginKey' | 'readme' | 'readmeTruncated'
  >,
): PluginDetailReadComponent {
  return async (componentType, componentFile) => {
    if (componentType === 'readme') {
      // The model already carries the README; no second request.
      return model.readme === null
        ? null
        : {
            frontmatter: {},
            body: model.readme,
            ...(model.readmeTruncated ? { truncated: true } : {}),
          };
    }
    // Connector apps have no document in the public catalog.
    if (componentType === 'app') return null;
    try {
      const response = await safeFetchJson(
        catalogPluginFileUrl(
          model.marketplaceId,
          model.pluginKey,
          componentFile,
        ),
        {
          // Public read: never attach the visitor's session to it.
          credentials: 'omit',
          cache: 'no-store',
          timeoutMs: COMPONENT_READ_TIMEOUT_MS,
        },
      );
      if (!response.ok) return null;
      return parseCatalogComponentContent(response.body);
    } catch {
      return null;
    }
  };
}

/** The catalog model as the shared host's structural plugin. */
export function catalogHostPlugin(
  model: CatalogPluginDetailModel,
): PluginDetailHostPlugin {
  const category = model.categories[0];
  return {
    // `name` stays the stable plugin key; the label is the listing name.
    name: model.pluginKey,
    displayName: model.name,
    marketplaceId: model.marketplaceId,
    ...(model.description ? { description: model.description } : {}),
    ...(model.version ? { version: model.version } : {}),
    ...(model.authorName ? { author: model.authorName } : {}),
    ...(category ? { category } : {}),
    ...(model.homepage ? { homepage: model.homepage } : {}),
    providerSupport: {
      claude: model.providerSupport.claude ? 'native' : 'none',
      codex: model.providerSupport.codex ? 'native' : 'none',
    },
    // The README section follows the stored listing text, not a tree guess.
    details: { ...model.details, hasReadme: model.readme !== null },
    // This page installs through the share's own CTA, never a host panel.
    builtIn: false,
    curated: false,
  };
}

/**
 * Harness rows from catalog provider support, through the same rule as the
 * desktop plugin page. `Not installed` is a display convention for a
 * supported harness: this page has not inspected any desktop, so it never
 * claims `Installed`.
 *
 * The public model states support as booleans and carries one `details`, so
 * it cannot tell native from compatibility Codex: each supported provider
 * reads `details` as its facet.
 */
export function catalogHarnessRows(
  model: Pick<CatalogPluginDetailModel, 'providerSupport' | 'details'>,
  /** From the selected computer's live snapshot (CAN-7442); else not installed. */
  installed = false,
): PluginHarnessRow[] {
  const { providerSupport, details } = model;
  return pluginHarnessRows({
    providerSupport: {
      claude: providerSupport.claude ? 'native' : 'none',
      codex: providerSupport.codex ? 'native' : 'none',
    },
    facets: {
      claude: providerSupport.claude ? { details } : undefined,
      codex: providerSupport.codex ? { details } : undefined,
    },
    installed,
    // No desktop to read harness gates from: list what every build offers.
    harnesses: ALWAYS_OFFERED_PLUGIN_HARNESSES,
  });
}

export function RemoteControlCatalogPluginDetail({
  model,
  brandName,
  primaryAction,
  headerActions,
  sharedContent,
  titleAs = 'h1',
  onOpenSource,
  relatedContent,
  installed = false,
}: {
  /**
   * Whether the selected computer's live snapshot has this plugin installed
   * (CAN-7442), for the harness rows. Absent: not installed.
   */
  installed?: boolean;
  /** Opens the account's cloud source for this catalog, when it has one. */
  onOpenSource?: () => void;
  model: CatalogPluginDetailModel;
  brandName: string;
  /**
   * The page's one accent action (Add). It joins the host's own action bar,
   * beside Back. Omitted on a share page, whose install CTA lives outside.
   */
  primaryAction?: ReactNode;
  headerActions?: ReactNode;
  /** The signed-in owner's "Shared by you" section (CAN-4842). */
  sharedContent?: ReactNode;
  relatedContent?: ReactNode;
  /** `h2` under a page that already has its own `h1`. */
  titleAs?: 'h1' | 'h2';
}): JSX.Element {
  const router = useRouter();
  const plugin = useMemo(() => catalogHostPlugin(model), [model]);
  const readComponent = useMemo(
    () => createCatalogReadComponent(model),
    [model],
  );
  const loadDetail = useCallback(() => Promise.resolve(plugin), [plugin]);
  const relatedItems = useMemo(
    () =>
      model.related.map((item) => ({ id: item.pluginKey, label: item.name })),
    [model.related],
  );
  const onOpenRelated = useCallback(
    (pluginKey: string): void => {
      const target = model.related.find((item) => item.pluginKey === pluginKey);
      if (target) router.push(target.href);
    },
    [model.related, router],
  );
  // Same resolver as the cards: a bundled product mark wins over the
  // catalog's manifest/stored logo.
  const logo = marketplacePluginLogo(model.marketplaceId, {
    name: model.pluginKey,
    author: model.authorName ?? undefined,
    ...(model.logoUrl ? { logoUrl: model.logoUrl } : {}),
    ...(model.homepage ? { homepage: model.homepage } : {}),
  });
  const harnessRows = useMemo(
    () => catalogHarnessRows(model, installed),
    [model, installed],
  );

  return (
    <div data-testid="remote-control-catalog-plugin-detail">
      <PluginDetailHost
        headerActions={headerActions}
        key={`${model.marketplaceId}/${model.pluginKey}`}
        plugin={plugin}
        titleAs={titleAs}
        authorDisplay={
          model.authorName
            ? marketplacePublisherDisplayName(model.authorName)
            : null
        }
        loadDetail={loadDetail}
        readComponent={readComponent}
        markdownOptions={CATALOG_MARKDOWN_OPTIONS}
        brandName={brandName}
        readme={
          model.readme === null
            ? undefined
            : { body: model.readme, truncated: model.readmeTruncated }
        }
        harnessRows={harnessRows}
        harnessCompatibility={model.harnessCompatibility}
        alternatives={model.alternatives}
        onOpenEntryId={(id) => router.push(id)}
        onOpenSource={onOpenSource}
        sourceName={marketplaceDisplayName(model.marketplaceName)}
        sharedContent={sharedContent}
        // The action declared in `installContent` registers with the host's
        // own action bar.
        {...(primaryAction
          ? {
              installContent: <DetailPageActions primary={primaryAction} />,
            }
          : {})}
        relatedItems={relatedItems}
        onOpenRelated={onOpenRelated}
        relatedContent={relatedContent}
        headerIcon={
          <WebMcpServerLogo
            {...logo}
            name={model.name}
            size={40}
            fallback="monogram"
            fit="contain"
          />
        }
      />
    </div>
  );
}
