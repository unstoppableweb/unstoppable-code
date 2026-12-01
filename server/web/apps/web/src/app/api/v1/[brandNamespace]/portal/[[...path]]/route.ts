/**
 * Tombstone for the retired brand-namespaced Portal routes (CAN-5986). Every
 * method on `/api/v1/[brandNamespace]/portal` and below answers 410
 * `portal_retired`, with no auth and no database read.
 *
 * This keeps URLs that already shipped answering; it is not a new route, so
 * the "new v1 routes have no brand segment" placement rule does not apply.
 */
import { v1Route } from '@/lib/observability/api-route';
import { portalRetiredResponse } from '@/lib/portal/retired';

const handle = v1Route(
  '[brandNamespace]/portal/[[...path]]',
  async (): Promise<Response> => portalRetiredResponse(),
);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
// Explicit, so HEAD and OPTIONS answer the same 410 instead of Next's
// implicit GET-derived HEAD and 204 OPTIONS. A split deployment's proxy still
// answers CORS preflights before any route runs (`backend-api/cors.ts`).
export const HEAD = handle;
export const OPTIONS = handle;
