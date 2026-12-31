export const PORTAL_RETIRED_CODE = 'portal_retired';

export function portalRetiredResponse(): Response {
  return Response.json(
    { code: PORTAL_RETIRED_CODE },
    { status: 410, headers: { 'cache-control': 'no-store' } },
  );
}
