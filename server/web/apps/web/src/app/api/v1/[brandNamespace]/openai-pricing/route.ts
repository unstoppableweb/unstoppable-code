import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { getOpenAiPricingPayload } from '@/lib/openai-pricing/openai-pricing';

const PRICING_HEADERS = {
  'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
  'Content-Type': 'application/json',
};

const PRICING_ERROR_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
};

export const GET = v1Route(
  '[brandNamespace]/openai-pricing',
  async (
    request: Request,
    context: {
      params:
        | Promise<{ brandNamespace?: string }>
        | { brandNamespace?: string };
    },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) {
      return brand;
    }

    try {
      return Response.json(await getOpenAiPricingPayload(), {
        headers: PRICING_HEADERS,
      });
    } catch {
      return Response.json(
        { error: 'OpenAI pricing data is unavailable' },
        { status: 500, headers: PRICING_ERROR_HEADERS },
      );
    }
  },
);
