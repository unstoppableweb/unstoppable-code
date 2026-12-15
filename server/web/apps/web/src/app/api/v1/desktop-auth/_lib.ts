import type { DesktopSignInStepResponse } from '@canopy/protocol/canopy-server/desktop-sign-in';
import { readBoundedJson } from '@/lib/desktop-auth/bounded-json';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** JSON answer for an in-app desktop sign-in step (CAN-10018). */
export function desktopStepResponse(
  body: DesktopSignInStepResponse,
  status = 200,
  retryAfterSeconds?: number,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...NO_STORE,
      ...(retryAfterSeconds === undefined
        ? {}
        : { 'Retry-After': String(retryAfterSeconds) }),
    },
  });
}

export async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    // Bounded: these routes are unauthenticated.
    const body = await readBoundedJson(request);
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? { ...body }
      : null;
  } catch {
    return null;
  }
}

export function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}
