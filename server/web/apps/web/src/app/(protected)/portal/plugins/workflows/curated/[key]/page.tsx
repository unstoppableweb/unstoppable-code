import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import { RemoteControlPluginsConnectPrompt } from '@/components/remote-control/plugins/remote-control-plugins-connect-prompt';
import { RemoteControlAutomationDetailPage } from '@/components/remote-control/plugins/automation-detail';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { AutomationCatalogError } from '@/lib/curated-automations/admin/errors';
import { getCuratedAutomation } from '@/lib/curated-automations/catalog-service';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { requirePortalPluginsAccess } from '../../../plugins-access';

async function loadCuratedAutomation(
  brandId: string,
  key: string,
): Promise<Awaited<ReturnType<typeof getCuratedAutomation>>> {
  try {
    return await getCuratedAutomation(brandId, key);
  } catch (error) {
    if (error instanceof AutomationCatalogError && error.status < 500) {
      notFound();
    }
    throw error;
  }
}

/**
 * `/portal/plugins/workflows/curated/[key]`: a curated catalog workflow
 * in the signed-in Marketplace. Catalog keys are validated before they reach
 * the service, and an entry this brand cannot see 404s like an unknown key.
 */
export default async function PortalCuratedAutomationDetailRoutePage({
  params,
}: {
  params: Promise<{ key: string }>;
}) {
  const { remoteControlEntitled } = await requirePortalPluginsAccess();

  const { key } = await params;
  if (!isCuratedCatalogKey(key) || key.length > 64) {
    notFound();
  }

  if (!remoteControlEntitled) {
    return <RemoteControlPluginsConnectPrompt remoteControlEntitled={false} />;
  }

  const [brand, requestHeaders] = await Promise.all([
    getBrandForCurrentRequest(),
    headers(),
  ]);
  const detail = await loadCuratedAutomation(brand.id, key);

  return (
    <RemoteControlAutomationDetailPage
      name={detail.name}
      description={detail.shortDescription}
      attribution={
        detail.authorName ? `Curated · ${detail.authorName}` : 'Curated'
      }
      automation={detail.automation}
      install={{
        kind: 'curated',
        key: detail.key,
        contentHash: detail.contentHash,
      }}
      showDesktopCta={!isMobileUserAgent(requestHeaders.get('user-agent'))}
      listing={{ kind: 'curated', summary: detail }}
    />
  );
}
