import 'server-only';
import { authorizeReleaseNotes } from './auth';
import {
  mutateReleaseNotes,
  parseReleaseNotesMutation,
  ReleaseNotesConflict,
} from './service';
import { readRequestBodyWithLimit } from '@/lib/uploads/request-body-limit';

/** CI-only transport; browser/session authentication grants no write authority. */
export async function releaseNotesWriteResponse(
  request: Request,
): Promise<Response> {
  let input;
  try {
    const bytes = await readRequestBodyWithLimit(request, 60_000, {
      totalTimeoutMs: 3_000,
    });
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    input = parseReleaseNotesMutation(value);
  } catch {
    return Response.json(
      { error: 'Invalid release notes request' },
      { status: 400 },
    );
  }
  let run;
  try {
    run = await authorizeReleaseNotes(request, input.operation);
  } catch {
    return Response.json(
      { error: 'Unauthorized release workflow' },
      { status: 401 },
    );
  }
  try {
    return Response.json(await mutateReleaseNotes(input, run));
  } catch (error) {
    const conflict =
      error instanceof ReleaseNotesConflict ||
      (typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        (error.code === 'P2034' || error.code === 'P2002'));
    return Response.json(
      {
        error: conflict
          ? 'Release notes conflict; review the current revision'
          : 'Release notes unavailable',
        ...(error instanceof ReleaseNotesConflict
          ? { currentRevision: error.currentRevision }
          : {}),
      },
      { status: conflict ? 409 : 503 },
    );
  }
}
