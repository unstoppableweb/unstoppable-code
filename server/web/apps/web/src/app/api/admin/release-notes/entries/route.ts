import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  listAdminReleaseNotes,
  mutateAdminReleaseNotes,
  ReleaseNotesAdminError,
} from '@/lib/release-notes/admin';
import {
  readAdminReleaseBody,
  releaseNotesAdminResponse,
  releaseNotesAdminError,
} from '@/lib/release-notes/admin-transport';
export const dynamic = 'force-dynamic';
export const GET = adminRoute(
  'release-notes/entries',
  async (request: Request) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return releaseNotesAdminResponse(
        await listAdminReleaseNotes(new URL(request.url).searchParams),
      );
    } catch (error) {
      return releaseNotesAdminError(error);
    }
  },
);
export const POST = adminRoute(
  'release-notes/entries',
  async (request: Request) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      const input = await readAdminReleaseBody(request);
      if (input.operation !== 'save' || input.expectedRevision !== 0)
        throw new ReleaseNotesAdminError(400, 'Create requires a new draft');
      return releaseNotesAdminResponse(
        await mutateAdminReleaseNotes(
          input.version,
          input,
          auth.principal.externalId,
        ),
        201,
      );
    } catch (error) {
      return releaseNotesAdminError(error);
    }
  },
);
