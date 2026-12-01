import { settingsBootstrapInputSchema } from '@canopy/protocol/settings';
import { v1Route } from '@/lib/observability/api-route';
import { loadSettingsBootstrap } from '@/lib/settings/page-data-service';
import {
  requireSettingsViewer,
  settingsJson,
  settingsJsonError,
} from '@/lib/settings/settings-route-support';

export const dynamic = 'force-dynamic';

/**
 * `GET /api/v1/settings/bootstrap[?organizationId=<id>]` — the hosted settings
 * rail and page gates for the session viewer (`SettingsBootstrap`, version 1).
 * An organization the viewer does not belong to yields `organization: null`.
 */
export const GET = v1Route(
  'settings/bootstrap',
  async (request: Request): Promise<Response> => {
    const viewer = await requireSettingsViewer(request);
    if (!viewer.ok) return viewer.response;

    // The request names at most one organization explicitly; a repeated
    // parameter is ambiguous and refused rather than resolved by position.
    const query = new URL(request.url).searchParams;
    if (query.getAll('organizationId').length > 1) {
      return settingsJsonError(400, 'Invalid settings bootstrap request');
    }
    const organizationId = query.get('organizationId');
    const input = settingsBootstrapInputSchema.safeParse(
      organizationId === null ? {} : { organizationId },
    );
    if (!input.success) {
      return settingsJsonError(400, 'Invalid settings bootstrap request');
    }

    return settingsJson(
      await loadSettingsBootstrap(
        { user: viewer.user },
        input.data.organizationId,
      ),
    );
  },
);
