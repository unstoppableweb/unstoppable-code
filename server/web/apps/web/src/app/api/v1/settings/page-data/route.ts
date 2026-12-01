import { aiGatewaySettingsPageDataInputSchema } from '@canopy/protocol/model-gateway';
import { readAiGatewayPageData } from '@/lib/model-gateway/page-data';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { settingsPageDataInputSchema } from '@canopy/protocol/settings';
import { v1Route } from '@/lib/observability/api-route';
import { loadSettingsPageData } from '@/lib/settings/page-data-service';
import {
  requireSettingsViewer,
  settingsJsonError,
  settingsOutcomeResponse,
  settingsPageRequestContext,
} from '@/lib/settings/settings-route-support';

export const dynamic = 'force-dynamic';

/**
 * `POST /api/v1/settings/page-data` with `{ route }` — the first-screen data
 * the route's web server loader reads, for the session viewer. A read, but a
 * POST so the structured route travels as a validated body.
 */
export const POST = v1Route(
  'settings/page-data',
  async (request: Request): Promise<Response> => {
    const viewer = await requireSettingsViewer(request);
    if (!viewer.ok) return viewer.response;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return settingsJsonError(400, 'Invalid settings page request');
    }
    const gatewayInput = aiGatewaySettingsPageDataInputSchema.safeParse(body);
    if (gatewayInput.success) {
      try {
        return Response.json(
          await readAiGatewayPageData(viewer.user, gatewayInput.data.route),
          { headers: { 'cache-control': 'private, no-store' } },
        );
      } catch (error) {
        return teamErrorResponse(error);
      }
    }
    const input = settingsPageDataInputSchema.safeParse(body);
    if (!input.success) {
      return settingsJsonError(400, 'Invalid settings page request');
    }

    return settingsOutcomeResponse(
      await loadSettingsPageData(
        { user: viewer.user },
        input.data.route,
        settingsPageRequestContext(request),
      ),
    );
  },
);
