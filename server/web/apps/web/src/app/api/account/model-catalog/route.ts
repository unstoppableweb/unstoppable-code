import { AI_GATEWAY_MODEL_CATALOG_VERSION } from '@canopy/protocol/ai-gateway-models';
import { CLOUD_SPEECH_MODELS } from '@canopy/protocol/canopy-core';
import { accountRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { getActiveAiGatewayModelCatalog } from '@/lib/ai-gateway-models/catalog-service';
import { NATIVE_ONLY_MODELS } from '@/lib/generated/native-only-models';

export const GET = accountRoute('model-catalog', async (request: Request) => {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;

  const gateway = await getActiveAiGatewayModelCatalog(
    AI_GATEWAY_MODEL_CATALOG_VERSION,
  );
  return Response.json({
    models: [
      ...gateway.models.map((model) => {
        return {
          id: model.gatewayId,
          label: model.label,
          ...(model.description ? { description: model.description } : {}),
          recommendedHarness: model.recommendedHarness,
        };
      }),
      ...NATIVE_ONLY_MODELS,
      // Paid cloud voices, so an enforcing organization can review them. The
      // model policy card is this route's only consumer and offers none of
      // these as chat models; unreviewed, they stay blocked and members get
      // the free voice.
      ...CLOUD_SPEECH_MODELS.map((model) => ({
        id: model.id,
        label: model.label,
        description: 'Speaking voice for read aloud and voice calls',
      })),
    ],
  });
});
