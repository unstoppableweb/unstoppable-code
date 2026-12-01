import type { PublisherSkillCatalog } from '@canopy/protocol';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { listMarketplaceSkills } from '@/lib/plugin-marketplaces/marketplace-skills';

/** Anonymous discovery of the same reviewed, brand-visible set as Marketplace. */
export const GET = v1Route(
  'marketplace/skills',
  async (): Promise<Response> => {
    const brand = await getBrandForCurrentRequest();
    const items = await listMarketplaceSkills(brand.id);
    const body: PublisherSkillCatalog = {
      skills: items.flatMap((item) =>
        item.externalId && item.sourceLabel
          ? [
              {
                externalId: item.externalId,
                name: item.name,
                description: item.description,
                publisher: item.sourceLabel,
              },
            ]
          : [],
      ),
    };
    return Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  },
);
