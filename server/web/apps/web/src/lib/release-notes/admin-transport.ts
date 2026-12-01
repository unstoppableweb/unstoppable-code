import 'server-only';
import { z } from 'zod';
import { readRequestBodyWithLimit } from '@/lib/uploads/request-body-limit';
import { parseAdminReleaseMutation, ReleaseNotesAdminError } from './admin';
import { ReleaseNotesConflict } from './service';
export async function readAdminReleaseBody(request: Request) {
  try {
    const body = await readRequestBodyWithLimit(request, 60_000, {
      totalTimeoutMs: 3_000,
    });
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    return parseAdminReleaseMutation(value);
  } catch {
    throw new ReleaseNotesAdminError(
      400,
      'Invalid notes. Use a stable version, a 40-character source commit, and 3–5 highlights.',
    );
  }
}
export function releaseNotesAdminResponse(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
export function releaseNotesAdminError(error: unknown) {
  if (error instanceof ReleaseNotesAdminError)
    return releaseNotesAdminResponse({ error: error.message }, error.status);
  if (error instanceof z.ZodError)
    return releaseNotesAdminResponse({ error: 'Invalid query or notes' }, 400);
  if (
    error instanceof ReleaseNotesConflict ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error.code === 'P2034' || error.code === 'P2002'))
  )
    return releaseNotesAdminResponse(
      { error: 'Notes changed; reload and review before saving' },
      409,
    );
  return releaseNotesAdminResponse({ error: 'Release notes unavailable' }, 503);
}
