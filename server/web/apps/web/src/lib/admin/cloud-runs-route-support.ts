import { CloudRunAdminError } from './cloud-runs-service';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** A service answer as an uncached JSON response. */
export function cloudRunAdminJson(body: unknown): Response {
  return Response.json(body, { headers: NO_STORE });
}

/** The service's refusals as JSON errors; anything else is rethrown. */
export function cloudRunAdminErrorResponse(error: unknown): Response {
  if (error instanceof CloudRunAdminError)
    return Response.json(
      { error: error.message },
      { status: error.status, headers: NO_STORE },
    );
  throw error;
}
