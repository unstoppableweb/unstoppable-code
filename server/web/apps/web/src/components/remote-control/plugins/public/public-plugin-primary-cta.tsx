'use client';

import type { JSX } from 'react';
import type { PublicPluginShareSnapshot } from '@canopy/protocol';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import { buildTryItPrompt } from '@canopy/protocol/try-it';
import { OpenInAppCta } from '@/components/share/open-in-app-cta';
import type { CatalogPluginDetailModel } from '@/lib/marketplace/catalog-plugin-detail-model';
import { WebTryItPrimaryCta } from '../web-try-it-primary-cta';

/** Public shares keep the original share's explicit Install handoff. */
export function PublicPluginPrimaryCta({
  share,
  brand,
  catalogDetail,
}: {
  share: PublicPluginShareSnapshot;
  brand: Pick<WebBrandRuntime, 'internalName' | 'displayName' | 'web'>;
  catalogDetail: CatalogPluginDetailModel | null;
}): JSX.Element | null {
  // Web skill detail pages are outside this slice.
  if (share.ref.type === 'skill') return null;
  return (
    <OpenInAppCta
      entity="plugin"
      externalId={share.externalId}
      scheme={brand.internalName}
      appName={brand.displayName}
      apiNamespace={brand.web.apiNamespace}
      intent="install"
      renderAction={(onInstall) => (
        <WebTryItPrimaryCta
          capability={{
            kind: 'plugin',
            sourceId: catalogDetail?.marketplaceId ?? share.marketplaceOrigin,
            catalogId: catalogDetail?.pluginKey ?? share.refKey,
            name: share.name,
          }}
          prompt={buildTryItPrompt({
            kind: 'plugin',
            name: share.name,
            description: catalogDetail?.description ?? share.description,
            tryNowPrompt: catalogDetail?.tryNowPrompt,
          })}
          runtimeSelections={
            catalogDetail
              ? {
                  skillRefs: [],
                  pluginRefs: [
                    {
                      marketplaceId: catalogDetail.marketplaceId,
                      pluginName: catalogDetail.pluginKey,
                    },
                  ],
                }
              : undefined
          }
          installation="catalog"
          {...(catalogDetail
            ? { harnessSupport: catalogDetail.providerSupport }
            : {})}
          onInstall={onInstall}
        />
      )}
    />
  );
}
