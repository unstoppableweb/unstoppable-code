/**
 * The answer every retired whole-workspace sharing URL gives (CAN-10121):
 * `410` with `{ code: 'shared_container_retired' }` and `no-store`. It needs
 * no auth and no database, so a shipped desktop, an old link, or a stale tab
 * learns the feature is gone instead of retrying or reading leftover rows.
 * Cloud chat sharing keeps its routes.
 */
export const SHARED_CONTAINER_RETIRED_CODE = 'shared_container_retired';

export function sharedContainerRetiredResponse(): Response {
  return Response.json(
    { code: SHARED_CONTAINER_RETIRED_CODE },
    { status: 410, headers: { 'cache-control': 'no-store' } },
  );
}
