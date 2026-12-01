/**
 * The answer every retired Portal URL gives (CAN-5986): `410` with
 * `{ code: 'portal_retired' }` and `no-store`, the body the Portal transport
 * admission already sent while its flag was off. It needs no auth and no
 * database: old desktops back off on it (1 s to 30 s), old mobile builds
 * treat it as unknown and retry harmlessly, and browser tabs opened before
 * the deploy get it until they reload.
 */
export const PORTAL_RETIRED_CODE = 'portal_retired';

export function portalRetiredResponse(): Response {
  return Response.json(
    { code: PORTAL_RETIRED_CODE },
    { status: 410, headers: { 'cache-control': 'no-store' } },
  );
}
