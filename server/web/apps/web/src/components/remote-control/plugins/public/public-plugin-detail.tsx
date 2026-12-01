import { marketplaceShareLink } from '@canopy/ui-app/sharing/marketplaceShareLink';
import type { JSX } from 'react';
import {
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
} from '@canopy/ui-shared/components/settings/SettingsRows';
import Link from 'next/link';
import type { PublicPluginShareSnapshot } from '@canopy/protocol';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { ShareEntityHeader } from '@/components/share/marketplace/share-entity-header';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import type { CatalogPluginDetailModel } from '@/lib/marketplace/catalog-plugin-detail-model';
import { RemoteControlCatalogPluginDetail } from './remote-control-catalog-plugin-detail';
import { shareLanderDescription } from '@/components/share/share-lander-description';
import { PublicPluginPrimaryCta } from './public-plugin-primary-cta';
import {
  RemoteControlSharedResourceMoreMenu,
  type RemoteControlSharedResourceUnshare,
} from '../remote-control-shared-unshare-action';
import { RemoteControlSharedByYou } from '../remote-control-shared-by-you';
import type { RemoteControlSharedByYouResource } from '../shared-detail-unshare';

export interface PublicPluginDetailBodyProps {
  unshare?: RemoteControlSharedResourceUnshare;
  origin?: string;
  itemId?: string;
  /**
   * The signed-in owner's audiences, shown in the catalog detail's Shared
   * by you slot (CAN-4842). Without a catalog entry the frame lists them.
   */
  sharedByYou?: RemoteControlSharedByYouResource;
  share: PublicPluginShareSnapshot;
  /** False on mobile browsers, which have no share handler. */
  showDesktopCta: boolean;
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
  /**
   * The eligible public catalog's current entry for the plugin this share
   * names, when it maps to one. It only enriches what is displayed: the
   * Install action below always targets the original share.
   */
  catalogDetail?: CatalogPluginDetailModel | null;
}

function providerLabel(snapshot: PublicPluginShareSnapshot): string | null {
  if (snapshot.ref.type === 'codex_plugin') return 'Codex';
  if (snapshot.ref.type === 'claude_plugin') return 'Claude';
  if (snapshot.ref.type === 'plugin' || snapshot.ref.type === 'skill') {
    return 'Claude and Codex';
  }
  return null;
}

function shareKindLabel(snapshot: PublicPluginShareSnapshot): string {
  return snapshot.ref.type === 'skill' ? 'Skill' : 'Plugin';
}

function ShareAttribution({ username }: { username: string }): JSX.Element {
  return (
    <>
      Shared by{' '}
      <Link
        href={PROFILE_PUBLIC_PATH(username)}
        className="fg-accent hover:underline"
      >
        @{username}
      </Link>
    </>
  );
}

/**
 * A public plugin reference: what it points at and the way to install it. A
 * plugin share copies nothing.
 *
 * With a catalog entry the main column is the shared plugin detail host
 * (CAN-2989); without one it is the thin reference header. The attribution
 * and the install aside are the same in both.
 */
export function PublicPluginDetailBody({
  share,
  origin,
  itemId,
  showDesktopCta,
  brand,
  catalogDetail = null,
  unshare,
  sharedByYou,
}: PublicPluginDetailBodyProps): JSX.Element {
  const provider = providerLabel(share);
  const primaryAction = (
    <PublicPluginPrimaryCta
      share={share}
      brand={brand}
      catalogDetail={catalogDetail}
    />
  );
  return (
    <div className="grid grid-flow-row gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 lg:order-1 lg:col-start-1">
        {catalogDetail ? (
          <>
            {share.authorUsername && (
              <p
                className="pb-4 text-xs fg-secondary"
                data-testid="plugin-share-attribution"
              >
                <ShareAttribution username={share.authorUsername} />
              </p>
            )}
            <RemoteControlCatalogPluginDetail
              headerActions={
                <RemoteControlSharedResourceMoreMenu
                  name={share.name}
                  unshare={unshare}
                  audienceFacts={sharedByYou?.facts}
                  origin={origin}
                  copy={(() => {
                    const link = marketplaceShareLink(origin, 'plugin', itemId);
                    return link
                      ? { link, access: { audience: 'public' } }
                      : null;
                  })()}
                />
              }
              sharedContent={
                sharedByYou ? (
                  <RemoteControlSharedByYou
                    resource={{ ...sharedByYou, origin }}
                  />
                ) : undefined
              }
              model={catalogDetail}
              brandName={brand.displayName}
              primaryAction={primaryAction}
            />
          </>
        ) : (
          <ShareEntityHeader
            name={share.name}
            description={shareLanderDescription(share.description, 'plugin')}
            meta={
              share.authorUsername ? (
                <ShareAttribution username={share.authorUsername} />
              ) : undefined
            }
          >
            <div className="pt-4">{primaryAction}</div>
          </ShareEntityHeader>
        )}
      </div>
      <aside
        data-testid="share-detail-aside"
        className="self-start lg:sticky lg:top-[calc(var(--public-header-offset,0px)+1.5rem)] lg:order-2 lg:col-start-2 lg:row-span-2"
      >
        {showDesktopCta && (
          <div className="flex flex-col items-start gap-3">
            <OpenInAppCta
              entity="plugin"
              externalId={share.externalId}
              scheme={brand.internalName}
              appName={brand.displayName}
              apiNamespace={brand.web.apiNamespace}
              intent="install"
              variant="secondary"
            />
          </div>
        )}
        <div className={showDesktopCta ? 'pt-6' : undefined}>
          <SettingsRowsSection title="Details">
            <SettingsRowsGroup>
              <SettingsRowsRow
                fact
                label="Type"
                control={
                  <SettingsRowsValue>{shareKindLabel(share)}</SettingsRowsValue>
                }
              />
              <SettingsRowsRow
                fact
                label="Marketplace"
                control={
                  <SettingsRowsValue>
                    {share.marketplaceOrigin}
                  </SettingsRowsValue>
                }
              />
              {provider && (
                <SettingsRowsRow
                  fact
                  label="Provider"
                  control={<SettingsRowsValue>{provider}</SettingsRowsValue>}
                />
              )}
            </SettingsRowsGroup>
          </SettingsRowsSection>
        </div>
      </aside>
    </div>
  );
}
