import { adminRoute } from '@/lib/observability/api-route';
import { requireAdminApi } from '@/lib/admin/route-support';
import {
  readAdminReleaseNotes,
  mutateAdminReleaseNotes,
  ReleaseNotesAdminError,
} from '@/lib/release-notes/admin';
import {
  readAdminReleaseBody,
  releaseNotesAdminResponse,
  releaseNotesAdminError,
} from '@/lib/release-notes/admin-transport';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ version: string }> };
export const GET = adminRoute(
  'release-notes/entries/[version]',
  async (request: Request, context: Context) => {
    const auth = await requireAdminApi(request);
    if (!auth.ok) return auth.response;
    try {
      return releaseNotesAdminResponse(
        await readAdminReleaseNotes(
          (await context.params).version,
          new URL(request.url).searchParams.get('revision'),
        ),
      );
    } catch (error) {
      return releaseNotesAdminError(error);
    }
  },
);
async function write(request: Request, context: Context) {
  const auth = await requireAdminApi(request);
  if (!auth.ok) return auth.response;
  try {
    const input = await readAdminReleaseBody(request);
    if ((request.method === 'DELETE') !== (input.operation === 'delete')) {
      throw new ReleaseNotesAdminError(
        400,
        'Use DELETE with a revision to remove notes',
      );
    }
    return releaseNotesAdminResponse(
      await mutateAdminReleaseNotes(
        (await context.params).version,
        input,
        auth.principal.externalId,
      ),
    );
  } catch (error) {
    return releaseNotesAdminError(error);
  }
}
export const PATCH = adminRoute('release-notes/entries/[version]', write);
export const DELETE = adminRoute('release-notes/entries/[version]', write);
