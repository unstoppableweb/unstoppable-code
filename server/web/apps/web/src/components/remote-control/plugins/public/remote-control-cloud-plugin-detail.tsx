'use client';

import type { JSX, ReactNode } from 'react';
import type {
  RemoteControlCloudPlugin,
  RemoteControlCloudPluginEntry,
} from '@/lib/marketplace/remote-control-cloud-plugin-model';
import type { CatalogPluginDetailModel } from '@/lib/marketplace/catalog-plugin-detail-model';
import {
  MarketplaceDetailPageShell,
  PluginCatalogDetail,
} from '@canopy/ui-app/capability';
import { buildTryItPrompt } from '@canopy/protocol/try-it';
import { useCustomizeDiscoveryEnabled } from '@canopy/ui-app/customize-discovery';
import { CLOUD_CURATED_PLUGIN_MARKETPLACE_ID } from '@/lib/capabilities/cloud-capability-ids';
import {
  DetailEntityTypeProvider,
  DetailPageActions,
} from '@canopy/ui-shared/components';
import { useRouter } from 'next/navigation';
import { useGuestGate } from '@/components/guest-gate';
import { currentGuestReturnPath } from '@/components/remote-control/sidebar/guest-sign-in';
import { RemoteControlMarketplaceDetailBreadcrumbs } from '../marketplace-detail-breadcrumbs';
import { RemoteControlMarketplaceDetailPageFrame } from '../marketplace-detail-page-frame';
import { WebMcpServerLogo } from '../remote-control-plugins-page';
import { RemoteControlCatalogPluginDetail } from './remote-control-catalog-plugin-detail';
import { WebTryItPrimaryCta } from '../web-try-it-primary-cta';
import type { MarketplacePluginInstall } from '../use-marketplace-plugin-install';

const ADD_SIGN_IN_PROMPT = {
  title: 'Sign in to add this plugin',
  body: 'Adding a plugin needs an account and the desktop app.',
} as const;

/**
 * What Add does: the host's own action for an account, and for a guest, who
 * has none, the sign-in gate returning to this plugin.
 */
function useAddAction(onAdd: (() => void) | undefined): () => void {
  const guestGate = useGuestGate();
  return (
    onAdd ??
    ((): void => {
      // Sign-in returns to this plugin, not to the default chat page.
      guestGate.interceptSignIn({
        ...ADD_SIGN_IN_PROMPT,
        callbackUrl: currentGuestReturnPath(),
      });
    })
  );
}

/**
 * The primary action's install props: the computer's live install when one
 * is offered, else the cloud catalog's state with the host's Add. Try it
 * starts a cloud chat, so once the computer has the plugin the action follows
 * the cloud catalog again, and its Install stays disabled rather than adding
 * the plugin to the computer a second time.
 */
function liveInstallCtaProps(
  liveInstall: MarketplacePluginInstall | null | undefined,
  add: () => void,
): {
  installation: 'catalog' | MarketplacePluginInstall['installation'];
  onInstall: () => void;
  installBusy?: boolean;
  installDisabled?: boolean;
} {
  if (!liveInstall) return { installation: 'catalog', onInstall: add };
  if (liveInstall.installation === 'installed')
    return {
      installation: 'catalog',
      onInstall: liveInstall.install,
      installDisabled: true,
    };
  return {
    installation: liveInstall.installation,
    onInstall: liveInstall.install,
    installBusy: liveInstall.busy,
  };
}

/**
 * The summary of a curated plugin from the cloud's public catalog (CAN-2989),
 * in the same shared `PluginCatalogDetail` the paired-desktop detail opens
 * with. A curated manifest carries no rich detail model, so it keeps this
 * summary where a system catalog plugin renders the full detail.
 *
 * Installing happens on the desktop, so Add asks a guest to sign in; for an
 * account `onAdd` is whatever the host can offer.
 */
export function RemoteControlCloudPluginSummary({
  entry,
  onAdd,
  liveInstall,
}: {
  entry: RemoteControlCloudPluginEntry;
  /** Omitted for a guest, who is asked to sign in instead. */
  onAdd?: () => void;
  /**
   * The selected computer's install (CAN-7442): Add installs there, and the
   * computer's snapshot says whether the plugin is installed.
   */
  liveInstall?: MarketplacePluginInstall | null;
}): JSX.Element {
  const add = useAddAction(onAdd);
  const catalogId = entry.catalogKey ?? entry.name;
  return (
    <div data-testid="remote-control-cloud-plugin-detail">
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="plugin"
        title={entry.name}
      />
      <MarketplaceDetailPageShell title={entry.name}>
        <DetailPageActions
          primary={
            <WebTryItPrimaryCta
              capability={{
                kind: 'plugin',
                sourceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
                catalogId,
                name: entry.name,
              }}
              prompt={buildTryItPrompt({
                kind: 'plugin',
                name: entry.name,
                description: entry.description,
                tryNowPrompt: entry.tryNowPrompt,
              })}
              // The cloud resolves a curated plugin by its key; a page
              // without the key keeps only the catalog identity.
              runtimeSelections={
                entry.catalogKey
                  ? {
                      skillRefs: [],
                      pluginRefs: [
                        {
                          marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
                          pluginName: entry.catalogKey,
                        },
                      ],
                    }
                  : undefined
              }
              {...liveInstallCtaProps(liveInstall, add)}
            />
          }
        />
        <PluginCatalogDetail
          entry={entry}
          McpServerLogoComponent={WebMcpServerLogo}
        />
      </MarketplaceDetailPageShell>
    </div>
  );
}

/**
 * The rich detail of a system catalog plugin (CAN-3929): the shared
 * `PluginDetailHost` public plugin shares mount, with Add in its action bar.
 *
 * It is what a guest sees, and what an account sees while no desktop can
 * answer for the plugin. The host owns Back and the action bar, so the shell
 * adds neither; nothing here talks to a paired desktop.
 */
export function RemoteControlCatalogPluginDetailSection({
  model,
  brandName,
  onAdd,
  titleAs,
  onOpenSource,
  related,
  liveInstall,
}: {
  model: CatalogPluginDetailModel;
  brandName: string;
  /** Omitted for a guest, who is asked to sign in instead. */
  onAdd?: () => void;
  titleAs: 'h1' | 'h2';
  /** Opens the account's cloud source; a guest's name stays plain text. */
  onOpenSource?: () => void;
  related?: ReactNode;
  /** The selected computer's install (CAN-7442), as for a curated plugin. */
  liveInstall?: MarketplacePluginInstall | null;
}): JSX.Element {
  const add = useAddAction(onAdd);
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  return (
    <div data-testid="remote-control-cloud-plugin-detail">
      <RemoteControlMarketplaceDetailBreadcrumbs
        kind="plugin"
        title={model.name}
      />
      <MarketplaceDetailPageShell title={model.name} contentOwnsTitle>
        <RemoteControlCatalogPluginDetail
          model={model}
          brandName={brandName}
          titleAs={titleAs}
          onOpenSource={onOpenSource}
          relatedContent={discoveryEnabled ? related : undefined}
          installed={liveInstall?.installation === 'installed'}
          primaryAction={
            <WebTryItPrimaryCta
              capability={{
                kind: 'plugin',
                sourceId: model.marketplaceId,
                catalogId: model.pluginKey,
                name: model.name,
              }}
              prompt={buildTryItPrompt({
                kind: 'plugin',
                name: model.name,
                description: model.description,
                tryNowPrompt: model.tryNowPrompt,
              })}
              runtimeSelections={{
                skillRefs: [],
                pluginRefs: [
                  {
                    marketplaceId: model.marketplaceId,
                    pluginName: model.pluginKey,
                  },
                ],
              }}
              harnessSupport={model.providerSupport}
              {...liveInstallCtaProps(liveInstall, add)}
            />
          }
        />
      </MarketplaceDetailPageShell>
    </div>
  );
}

/**
 * The cloud catalog's plugin as a whole Marketplace page: for a guest, and for
 * an account that cannot pair a desktop.
 */
export function RemoteControlCloudPluginDetailPage({
  plugin,
  addHref,
  banner,
  brandName,
  children,
}: {
  plugin: RemoteControlCloudPlugin;
  /**
   * Where Add leads for an account, which has no sign-in to be asked for.
   * Omitted for a guest.
   */
  addHref?: string;
  /** A notice above the summary, such as an account's connect banner. */
  banner?: ReactNode;
  brandName: string;
  children?: ReactNode;
}): JSX.Element {
  const router = useRouter();
  const onAdd = addHref ? (): void => router.push(addHref) : undefined;
  return (
    <DetailEntityTypeProvider kind="plugin">
      <RemoteControlMarketplaceDetailPageFrame
        banner={banner}
        headingAs={plugin.source === 'catalog' ? 'p' : 'h1'}
      >
        {plugin.source === 'catalog' ? (
          <RemoteControlCatalogPluginDetailSection
            model={plugin.model}
            brandName={brandName}
            onAdd={onAdd}
            titleAs="h1"
            related={children}
          />
        ) : (
          <>
            <RemoteControlCloudPluginSummary
              entry={plugin.entry}
              onAdd={onAdd}
            />
            {children}
          </>
        )}
      </RemoteControlMarketplaceDetailPageFrame>
    </DetailEntityTypeProvider>
  );
}
