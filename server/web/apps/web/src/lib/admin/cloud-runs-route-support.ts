import { CloudRunAdminError } from './cloud-runs-service';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function cloudRunAdminJson(body: unknown): Response {
  return Response.json(body, { headers: NO_STORE });
}

export function cloudRunAdminErrorResponse(error: unknown): Response {
  if (error instanceof CloudRunAdminError)
    return Response.json(
      { error: error.message },
      { status: error.status, headers: NO_STORE },
    );
  throw error;
}
